import type Stripe from 'npm:stripe@14.11.0';
import { serviceClient } from './clients.ts';
import { applyDebitPlan } from './bankedHours.ts';
import { sendEmail } from './email.ts';
import { getLessonPackage, addMinutesToTime, DEFAULT_LESSON_MINUTES } from './lessons.ts';

const toMinutes = (t: string) => {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + m;
};

// Recover the booking payload for a Checkout Session. New sessions store the
// payload in pending_checkouts and put only a short token (bd_ref) in metadata,
// so metadata stays tiny. Older/in-flight sessions may still carry the payload
// as chunks (bd_count + bd_0..bd_n) or the legacy single `bookingData` key —
// both remain supported for backward compatibility.
export async function readBookingData(
  metadata: Record<string, string> | null,
  db: ReturnType<typeof serviceClient>
): Promise<any> {
  if (!metadata) throw new Error('No metadata on session');
  if (metadata.bd_ref) {
    const { data, error } = await db
      .from('pending_checkouts')
      .select('data')
      .eq('token', metadata.bd_ref)
      .single();
    if (error || !data) throw new Error('Booking data not found for checkout reference');
    return data.data;
  }
  if (metadata.bd_count) {
    const n = parseInt(metadata.bd_count, 10);
    let s = '';
    for (let i = 0; i < n; i++) s += metadata[`bd_${i}`] ?? '';
    return JSON.parse(s);
  }
  if (metadata.bookingData) return JSON.parse(metadata.bookingData);
  throw new Error('No bookingData in session metadata');
}

type FinalizeResult =
  | {
      success: true;
      bookings: any[];
      alreadyProcessed?: boolean;
      kind?: 'member' | 'regular' | 'package' | 'lesson';
      hourPackage?: any;
      lessonPurchase?: any;
    }
  | { success: false; conflict?: true; error: string };

// Single source of truth for turning a completed Checkout Session into booking
// rows. Idempotent (safe to call from both the success page and the webhook),
// re-checks availability, and treats the DB exclusion constraint as the final
// authority on double-booking. Releases the card hold on any conflict.
export async function finalizeBookingFromSession(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  opts: { db?: ReturnType<typeof serviceClient>; fallbackUserId?: string } = {}
): Promise<FinalizeResult> {
  const db = opts.db ?? serviceClient();

  if (session.status !== 'complete') {
    return { success: false, error: 'Checkout session not completed' };
  }
  const paymentIntentId = session.payment_intent as string;
  if (!paymentIntentId) return { success: false, error: 'No payment intent found' };

  const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
  if (paymentIntent.status !== 'requires_capture' && paymentIntent.status !== 'succeeded') {
    return { success: false, error: `Payment not authorized. Status: ${paymentIntent.status}` };
  }

  // Prime member bookings are finalized into member_bookings, not bookings.
  if ((session.metadata as Record<string, string>)?.booking_kind === 'member') {
    return finalizeMemberBooking(stripe, session, db, paymentIntentId);
  }

  // Banked-hours package purchases credit the ledger instead of creating a booking.
  if ((session.metadata as Record<string, string>)?.booking_kind === 'package') {
    return finalizeHourPackage(session, db, paymentIntentId);
  }

  // Lesson purchases grant lesson credits (a "bank") and schedule the first
  // lesson into the chosen slot. Immediate charge like packages.
  if ((session.metadata as Record<string, string>)?.booking_kind === 'lesson') {
    return finalizeLessonPurchase(session, db, paymentIntentId);
  }

  // VIP banked-hours booking: the surcharge hold succeeded — create the booking
  // and debit the hours now.
  if ((session.metadata as Record<string, string>)?.booking_kind === 'banked') {
    return finalizeBankedBooking(stripe, session, db, paymentIntentId);
  }

  // The card hold is already authorized at this point, so ANY failure from here
  // on MUST release it — otherwise the customer is left with a pending hold and
  // no reservation ("it charged me and then booted me"). readBookingData can
  // throw if the staged payload is missing/unreadable; release before surfacing.
  let bookingData: any;
  try {
    bookingData = await readBookingData(session.metadata as Record<string, string>, db);
  } catch (readErr) {
    console.error('readBookingData failed after auth; releasing hold:', (readErr as any)?.message);
    await releaseHold(stripe, paymentIntentId);
    const customerMessage =
      "We couldn't retrieve your booking details, so your card hold has been released (no charge). Please try booking again.";
    await notifyOwnerBookingFailure({
      severity: 'error',
      stage: 'Could not retrieve the staged booking details after payment was authorized',
      customerMessage,
      internal: (readErr as any)?.message || String(readErr),
      customerName: session.customer_details?.name,
      customerEmail: session.customer_details?.email,
      paymentMethod: 'Credit card'
    });
    return { success: false, error: customerMessage };
  }
  const customerId = (session.metadata?.customerId as string) || opts.fallbackUserId || null;

  // Idempotency: bookings already created for this payment intent? Return them.
  const { data: existing } = await db
    .from('bookings')
    .select('*')
    .eq('stripe_payment_id', paymentIntentId);
  if (existing && existing.length > 0) {
    return { success: true, bookings: existing, alreadyProcessed: true };
  }

  // Fast-path app-level availability re-check (cheap, friendly error). A bay is
  // unavailable if it overlaps an active booking OR an admin schedule block for
  // the same date/time. Checking blocks here is the real backstop: it stops ANY
  // path (regular booking or specials) from landing on a bay the admin blocked,
  // since the DB exclusion constraint only guards booking-vs-booking overlaps.
  const newStart = toMinutes(bookingData.time);
  const newEnd = toMinutes(bookingData.endTime);
  const { data: sameDay } = await db
    .from('bookings')
    .select('*')
    .eq('booking_date', bookingData.date);
  // Member bookings hold a bay too, but live in a SEPARATE table that the
  // bookings_no_overlap exclusion constraint does not cover. Without this check
  // a regular booking could be created on top of a member's reservation (the
  // member side already cross-checks the regular table in finalizeMemberBooking).
  const { data: memberDay } = await db
    .from('member_bookings')
    .select('simulator_id,start_time,end_time,status')
    .eq('booking_date', bookingData.date)
    .neq('status', 'cancelled');
  const { data: dayBlocks } = await db
    .from('schedule_blocks')
    .select('*')
    .eq('block_date', bookingData.date);

  const conflicts: string[] = [];
  const blocked: string[] = [];
  for (const bayInfo of bookingData.selectedBays) {
    const overlap =
      (sameDay || []).some((b: any) => {
        if (b.simulator_id !== bayInfo.bayId) return false;
        if (b.status === 'cancelled') return false;
        return newStart < toMinutes(b.end_time) && newEnd > toMinutes(b.start_time);
      }) ||
      (memberDay || []).some((b: any) => {
        if (b.simulator_id !== bayInfo.bayId) return false;
        return newStart < toMinutes(b.end_time) && newEnd > toMinutes(b.start_time);
      });
    if (overlap) {
      conflicts.push(bayInfo.bayName);
      continue;
    }
    const hitsBlock = (dayBlocks || []).some((blk: any) => {
      if (blk.simulator_id !== bayInfo.bayId) return false;
      const bStart = toMinutes(blk.start_time);
      const bEnd = toMinutes(blk.end_time);
      if (Number.isNaN(bStart) || Number.isNaN(bEnd)) return false;
      return newStart < bEnd && newEnd > bStart;
    });
    if (hitsBlock) blocked.push(bayInfo.bayName);
  }
  if (conflicts.length > 0 || blocked.length > 0) {
    await releaseHold(stripe, paymentIntentId);
    const names = [...conflicts, ...blocked].join(', ');
    const customerMessage = `Sorry, ${names} is no longer available for that time. Your card hold has been released — please choose another time.`;
    await notifyOwnerBookingFailure({
      severity: 'boot',
      stage:
        conflicts.length > 0 && blocked.length > 0
          ? 'Bay(s) were already booked / blocked when payment completed'
          : conflicts.length > 0
            ? 'Bay(s) were already booked by someone else when payment completed'
            : 'Bay(s) were covered by an admin schedule block when payment completed',
      customerMessage,
      customerName: bookingData.customerName,
      customerEmail: bookingData.customerEmail,
      customerPhone: bookingData.customerPhone,
      location: bookingData.location,
      date: bookingData.date,
      startTime: bookingData.time,
      endTime: bookingData.endTime,
      bays: [...conflicts, ...blocked],
      paymentMethod: 'Credit card'
    });
    return { success: false, conflict: true, error: customerMessage };
  }

  const rows = bookingData.selectedBays.map((bayInfo: any) => ({
    simulator_id: bayInfo.bayId,
    simulator_name: bayInfo.bayName,
    location: bookingData.location,
    customer_id: customerId,
    customer_name: bookingData.customerName,
    customer_email: bookingData.customerEmail,
    customer_phone: bookingData.customerPhone,
    booking_date: bookingData.date,
    start_time: bookingData.time,
    end_time: bookingData.endTime,
    duration_hours: bookingData.duration,
    total_cost: bayInfo.cost,
    // number_of_players is NOT NULL with no default — guard against a missing
    // value (which would otherwise fail the insert and strand the hold). A
    // booking always has at least one player; this field is informational only.
    number_of_players: Number(bookingData.playerCount) > 0 ? Number(bookingData.playerCount) : 1,
    payment_method: 'credit_card',
    payment_status: 'authorized',
    status: 'confirmed',
    notes: bookingData.notes || '',
    check_in_status: 'not_arrived',
    special_id: bookingData.specialId || null,
    bay_locked: bookingData.bayPreference || false,
    stripe_payment_id: paymentIntentId
  }));

  const { data: created, error } = await db.from('bookings').insert(rows).select();

  if (error) {
    // 23P01 = exclusion_violation: the DB rejected an overlap that slipped past
    // the app-level check (true race). Release the hold and report a conflict.
    const isOverlap =
      (error as any).code === '23P01' ||
      /bookings_no_overlap|exclusion/i.test(error.message || '');
    if (isOverlap) {
      // Another request may have created the booking for this PI concurrently —
      // re-check so we return success instead of a false conflict.
      const { data: now } = await db
        .from('bookings')
        .select('*')
        .eq('stripe_payment_id', paymentIntentId);
      if (now && now.length > 0) {
        return { success: true, bookings: now, alreadyProcessed: true };
      }
      await releaseHold(stripe, paymentIntentId);
      const customerMessage =
        'Sorry, that bay and time was just booked by someone else. Your card hold has been released — please choose another time.';
      await notifyOwnerBookingFailure({
        severity: 'boot',
        stage: 'Database rejected a simultaneous double-booking (race with another customer)',
        customerMessage,
        customerName: bookingData.customerName,
        customerEmail: bookingData.customerEmail,
        customerPhone: bookingData.customerPhone,
        location: bookingData.location,
        date: bookingData.date,
        startTime: bookingData.time,
        endTime: bookingData.endTime,
        bays: (bookingData.selectedBays || []).map((b: any) => b.bayName),
        paymentMethod: 'Credit card'
      });
      return { success: false, conflict: true, error: customerMessage };
    }
    // Any OTHER insert failure (e.g. a NOT NULL / foreign-key / check violation)
    // is NOT a double-booking but still leaves the card hold authorized with no
    // booking row — the exact "charged then booted, no reservation" symptom.
    // Release the hold so the customer is never charged for a booking we failed
    // to create, log the real DB error for diagnosis, and return a clean failure
    // instead of a raw 500. (finalize stays idempotent, so a later webhook retry
    // on a now-cancelled hold simply reports "not authorized" — no late booking.)
    console.error(
      'Booking insert failed (non-overlap); releasing hold:',
      (error as any)?.code || '',
      (error as any)?.message || error
    );
    await releaseHold(stripe, paymentIntentId);
    const customerMessage =
      "Something went wrong creating your reservation, so your card hold has been released (no charge). Please try again, or contact us if it keeps happening.";
    await notifyOwnerBookingFailure({
      severity: 'error',
      stage: 'The reservation could not be saved to the database (non-overlap error)',
      customerMessage,
      internal: `${(error as any)?.code || ''} ${(error as any)?.message || ''}`.trim(),
      customerName: bookingData.customerName,
      customerEmail: bookingData.customerEmail,
      customerPhone: bookingData.customerPhone,
      location: bookingData.location,
      date: bookingData.date,
      startTime: bookingData.time,
      endTime: bookingData.endTime,
      bays: (bookingData.selectedBays || []).map((b: any) => b.bayName),
      paymentMethod: 'Credit card'
    });
    return { success: false, error: customerMessage };
  }

  await notifyOwnerNewBooking({
    kind: 'online',
    customerName: bookingData.customerName,
    customerEmail: bookingData.customerEmail,
    customerPhone: bookingData.customerPhone,
    location: bookingData.location,
    date: bookingData.date,
    startTime: bookingData.time,
    endTime: bookingData.endTime,
    bays: (bookingData.selectedBays || []).map((b: any) => b.bayName),
    players: bookingData.playerCount,
    total: (created || []).reduce((sum: number, r: any) => sum + (Number(r.total_cost) || 0), 0),
    paymentMethod: 'Credit card',
    notes: bookingData.notes
  });

  return { success: true, bookings: created };
}

// Turn a completed prime-member checkout into a member_booking row. Idempotent
// (keyed on stripe_payment_id), re-checks conflicts across both booking tables,
// and releases the hold if the bay was taken in the meantime.
async function finalizeMemberBooking(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  db: ReturnType<typeof serviceClient>,
  paymentIntentId: string
): Promise<FinalizeResult> {
  const d = await readBookingData(session.metadata as Record<string, string>, db);

  // Idempotency: already created for this payment intent?
  const { data: existing } = await db
    .from('member_bookings')
    .select('*')
    .eq('stripe_payment_id', paymentIntentId);
  if (existing && existing.length > 0) {
    return { success: true, bookings: existing, alreadyProcessed: true, kind: 'member' };
  }

  // Conflict re-check across regular + member bookings AND admin schedule
  // blocks — a blocked bay must never be bookable by any path.
  const s = toMinutes(d.startTime);
  const e = toMinutes(d.endTime);
  const [{ data: reg }, { data: mem }, { data: blk }] = await Promise.all([
    db.from('bookings').select('start_time,end_time,status,simulator_id')
      .eq('simulator_id', d.simulatorId).eq('booking_date', d.date).neq('status', 'cancelled'),
    db.from('member_bookings').select('start_time,end_time,status,simulator_id')
      .eq('simulator_id', d.simulatorId).eq('booking_date', d.date).neq('status', 'cancelled'),
    db.from('schedule_blocks').select('start_time,end_time,simulator_id')
      .eq('simulator_id', d.simulatorId).eq('block_date', d.date)
  ]);
  const clash = [...(reg || []), ...(mem || []), ...(blk || [])].some(
    (b: any) => s < toMinutes(b.end_time) && e > toMinutes(b.start_time)
  );
  if (clash) {
    await releaseHold(stripe, paymentIntentId);
    const customerMessage =
      'Sorry, that bay was just booked by someone else. Your card hold has been released — please choose another time.';
    await notifyOwnerBookingFailure({
      severity: 'boot',
      stage: 'Bay was already booked/blocked when this member prime booking completed',
      customerMessage,
      customerName: d.memberName,
      customerEmail: d.memberEmail,
      location: d.location,
      date: d.date,
      startTime: d.startTime,
      endTime: d.endTime,
      bays: d.simulatorName ? [d.simulatorName] : [],
      paymentMethod: 'Member (prime)'
    });
    return { success: false, conflict: true, error: customerMessage };
  }

  const { data: created, error } = await db
    .from('member_bookings')
    .insert({
      membership_id: d.membershipId,
      member_email: d.memberEmail,
      member_name: d.memberName,
      simulator_id: d.simulatorId,
      simulator_name: d.simulatorName,
      location: d.location,
      booking_date: d.date,
      start_time: d.startTime,
      end_time: d.endTime,
      duration_hours: d.durationHours,
      total_cost: d.totalCost,
      status: 'confirmed',
      check_in_status: 'not_arrived',
      included: false,
      is_prime: true,
      guest_pass_used: !!d.wantsGuest && !d.guestChargeDue,
      guest_charge_due: !!d.guestChargeDue,
      payment_status: 'authorized',
      stripe_payment_id: paymentIntentId,
      is_exclusive_hours: false
    })
    .select();
  if (error) {
    // Concurrent insert for the same PI?
    const { data: now } = await db
      .from('member_bookings')
      .select('*')
      .eq('stripe_payment_id', paymentIntentId);
    if (now && now.length > 0) {
      return { success: true, bookings: now, alreadyProcessed: true, kind: 'member' };
    }
    await notifyOwnerBookingFailure({
      severity: 'error',
      stage: 'A member prime booking could not be saved to the database',
      customerMessage: 'Member prime booking failed to save.',
      internal: `${(error as any)?.code || ''} ${(error as any)?.message || ''}`.trim(),
      customerName: d.memberName,
      customerEmail: d.memberEmail,
      location: d.location,
      date: d.date,
      startTime: d.startTime,
      endTime: d.endTime,
      bays: d.simulatorName ? [d.simulatorName] : [],
      paymentMethod: 'Member (prime)'
    });
    throw error;
  }

  await notifyOwnerNewBooking({
    kind: 'prime member',
    customerName: d.memberName,
    customerEmail: d.memberEmail,
    location: d.location,
    date: d.date,
    startTime: d.startTime,
    endTime: d.endTime,
    bays: d.simulatorName ? [d.simulatorName] : [],
    total: d.totalCost,
    paymentMethod: d.wantsGuest
      ? (d.guestChargeDue ? 'Member (guest — fee due at desk)' : 'Member (guest pass)')
      : 'Member'
  });

  return { success: true, bookings: created, kind: 'member' };
}

// Credit a completed package purchase to the customer's hour ledger. Idempotent
// via the (stripe_payment_id, reason) unique index — a duplicate success-page /
// webhook call hits the constraint and we return the existing credit instead.
async function finalizeHourPackage(
  session: Stripe.Checkout.Session,
  db: ReturnType<typeof serviceClient>,
  paymentIntentId: string
): Promise<FinalizeResult> {
  const m = (session.metadata || {}) as Record<string, string>;
  const email = (m.customerEmail || session.customer_details?.email || '').toLowerCase();
  const kind = m.hour_kind === 'peak' ? 'peak' : 'off_peak';
  const size = parseInt(m.package_size || '0', 10);
  const price = Number(m.price || 0);
  const location = m.location || null;
  const userId = m.customerId || null;

  // Idempotency: already credited for this payment intent?
  const { data: existing } = await db
    .from('hour_transactions')
    .select('*')
    .eq('stripe_payment_id', paymentIntentId)
    .eq('reason', 'purchase');
  if (existing && existing.length > 0) {
    return { success: true, bookings: [], alreadyProcessed: true, kind: 'package', hourPackage: existing[0] };
  }

  const row = {
    user_email: email,
    user_id: userId,
    kind,
    hours: size,
    reason: 'purchase',
    package_size: size,
    amount_paid: price,
    location,
    stripe_payment_id: paymentIntentId,
    created_by: 'system',
    note: `Purchased ${size}h ${kind} package`
  };

  const { data: created, error } = await db.from('hour_transactions').insert(row).select().single();
  if (error) {
    // 23505 = unique_violation: a concurrent call already credited this PI.
    if ((error as any).code === '23505') {
      const { data: now } = await db
        .from('hour_transactions')
        .select('*')
        .eq('stripe_payment_id', paymentIntentId)
        .eq('reason', 'purchase');
      if (now && now.length > 0) {
        return { success: true, bookings: [], alreadyProcessed: true, kind: 'package', hourPackage: now[0] };
      }
    }
    throw error;
  }

  return { success: true, bookings: [], kind: 'package', hourPackage: created };
}

// Credit a completed lesson-package purchase to the customer's lesson bank and
// schedule the FIRST lesson into the slot they chose at checkout. The full
// package's worth of credits is granted; if a first slot was chosen and is still
// open, one credit is immediately debited for it (net bank = credits - 1). If
// the slot was taken in the meantime, all credits stay in the bank so the
// customer can rebook — money is already charged (immediate payment), so we
// never fail the purchase over a lost slot.
//
// Idempotent via the (stripe_payment_id, reason) unique index: a duplicate
// success-page / webhook call hits the constraint and returns the existing rows.
async function finalizeLessonPurchase(
  session: Stripe.Checkout.Session,
  db: ReturnType<typeof serviceClient>,
  paymentIntentId: string
): Promise<FinalizeResult> {
  const m = (session.metadata || {}) as Record<string, string>;
  const email = (m.customerEmail || session.customer_details?.email || '').toLowerCase();
  const userId = m.customerId || null;
  const location = m.location || null;
  const pkg = getLessonPackage(m.package_id || '');
  if (!pkg) return { success: false, error: 'Unknown lesson package.' };
  const price = Number(m.price || pkg.price);
  const lessonDate = m.lesson_date || null;
  const startTime = m.start_time || null;
  const customerName = m.customer_name || session.customer_details?.name || '';
  const customerPhone = m.customer_phone || '';

  // Idempotency: already credited for this payment intent?
  const { data: existingCredit } = await db
    .from('lesson_credit_transactions')
    .select('*')
    .eq('stripe_payment_id', paymentIntentId)
    .eq('reason', 'purchase');
  if (existingCredit && existingCredit.length > 0) {
    const { data: firstBooking } = await db
      .from('lesson_bookings')
      .select('*')
      .eq('stripe_payment_id', paymentIntentId)
      .limit(1);
    return {
      success: true,
      bookings: firstBooking || [],
      alreadyProcessed: true,
      kind: 'lesson',
      lessonPurchase: { credit: existingCredit[0], booking: firstBooking?.[0] || null, packageType: pkg.packageType }
    };
  }

  // 1) Grant all of the package's credits.
  const { data: credit, error: creditErr } = await db
    .from('lesson_credit_transactions')
    .insert({
      user_email: email,
      user_id: userId,
      location,
      delta: pkg.credits,
      reason: 'purchase',
      package_type: pkg.packageType,
      amount_paid: price,
      stripe_payment_id: paymentIntentId,
      created_by: 'system',
      note: `Purchased ${pkg.label}`
    })
    .select()
    .single();
  if (creditErr) {
    // 23505 = unique_violation: a concurrent call already credited this PI.
    if ((creditErr as any).code === '23505') {
      const { data: now } = await db
        .from('lesson_credit_transactions')
        .select('*')
        .eq('stripe_payment_id', paymentIntentId)
        .eq('reason', 'purchase');
      const { data: firstBooking } = await db
        .from('lesson_bookings')
        .select('*')
        .eq('stripe_payment_id', paymentIntentId)
        .limit(1);
      if (now && now.length > 0) {
        return {
          success: true,
          bookings: firstBooking || [],
          alreadyProcessed: true,
          kind: 'lesson',
          lessonPurchase: { credit: now[0], booking: firstBooking?.[0] || null, packageType: pkg.packageType }
        };
      }
    }
    throw creditErr;
  }

  // 2) Schedule the first lesson at the chosen time (best effort). No bay is
  //    assigned here — the admin assigns one afterward from the Lesson Schedule.
  let firstBooking: any = null;
  if (lessonDate && startTime && location) {
    const endTime = addMinutesToTime(startTime, DEFAULT_LESSON_MINUTES);
    const { data: b, error: bErr } = await db
      .from('lesson_bookings')
      .insert({
        customer_id: userId,
        customer_name: customerName,
        customer_email: email,
        customer_phone: customerPhone,
        location,
        lesson_date: lessonDate,
        start_time: startTime,
        end_time: endTime,
        duration_minutes: DEFAULT_LESSON_MINUTES,
        booking_source: pkg.credits > 1 ? 'package' : 'single',
        package_type: pkg.packageType,
        amount_paid: price,
        stripe_payment_id: paymentIntentId,
        status: 'confirmed'
      })
      .select()
      .single();
    // On a lost-time race (overlap exclusion 23P01 / unique 23505) we simply
    // skip the first booking and leave every credit in the bank — no money is
    // lost since the package was already charged.
    if (!bErr && b) {
      firstBooking = b;
      await db.from('lesson_credit_transactions').insert({
        user_email: email,
        user_id: userId,
        location,
        delta: -1,
        reason: 'booking',
        package_type: pkg.packageType,
        lesson_booking_id: b.id,
        stripe_payment_id: paymentIntentId,
        created_by: 'system',
        note: `Scheduled first lesson ${lessonDate} ${startTime}`
      });
    } else if (bErr) {
      console.error('First-lesson scheduling skipped (banked instead):', (bErr as any).message);
    }
  }

  await notifyOwnerNewBooking({
    kind: 'lesson',
    customerName,
    customerEmail: email,
    customerPhone,
    location,
    date: firstBooking?.lesson_date,
    startTime: firstBooking?.start_time,
    endTime: firstBooking?.end_time,
    bays: [`${pkg.label} w/ Brandon Sigette`],
    total: price,
    paymentMethod: 'Credit card',
    notes: firstBooking
      ? `First lesson scheduled — ASSIGN A BAY in the Lesson Schedule to block it from public booking. Bank remaining: ${pkg.credits - 1}.`
      : `No time scheduled at checkout. ${pkg.credits} lesson credit(s) banked.`
  });

  return {
    success: true,
    bookings: firstBooking ? [firstBooking] : [],
    kind: 'lesson',
    lessonPurchase: { credit, booking: firstBooking, packageType: pkg.packageType }
  };
}

// Finalize a VIP banked-hours booking after its surcharge hold is authorized:
// create the booking (payment_method = banked_hours) and debit the hours.
// Idempotent via bookings.stripe_payment_id.
async function finalizeBankedBooking(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  db: ReturnType<typeof serviceClient>,
  paymentIntentId: string
): Promise<FinalizeResult> {
  const m = (session.metadata || {}) as Record<string, string>;
  let d: any;
  try {
    d = JSON.parse(m.banked || '{}');
  } catch {
    await notifyOwnerBookingFailure({
      severity: 'error',
      stage: 'VIP banked-hours booking data was malformed and could not be read',
      customerMessage: 'Malformed banked booking data.',
      customerEmail: session.customer_details?.email,
      customerName: session.customer_details?.name,
      paymentMethod: 'Banked hours (VIP surcharge)'
    });
    return { success: false, error: 'Malformed banked booking data.' };
  }

  // Idempotency: already created for this payment intent?
  const { data: existing } = await db
    .from('bookings')
    .select('*')
    .eq('stripe_payment_id', paymentIntentId);
  if (existing && existing.length > 0) {
    return { success: true, bookings: existing, alreadyProcessed: true };
  }

  // Conflict re-check across both booking tables AND admin schedule blocks —
  // a blocked bay must never be bookable by any path.
  const s = toMinutes(d.startTime);
  const e = toMinutes(d.endTime);
  const [{ data: reg }, { data: mem }, { data: blk }] = await Promise.all([
    db.from('bookings').select('start_time,end_time,status,simulator_id')
      .eq('simulator_id', d.simulatorId).eq('booking_date', d.bookingDate).neq('status', 'cancelled'),
    db.from('member_bookings').select('start_time,end_time,status,simulator_id')
      .eq('simulator_id', d.simulatorId).eq('booking_date', d.bookingDate).neq('status', 'cancelled'),
    db.from('schedule_blocks').select('start_time,end_time,simulator_id')
      .eq('simulator_id', d.simulatorId).eq('block_date', d.bookingDate)
  ]);
  const clash = [...(reg || []), ...(mem || []), ...(blk || [])].some(
    (b: any) => s < toMinutes(b.end_time) && e > toMinutes(b.start_time)
  );
  if (clash) {
    await releaseHold(stripe, paymentIntentId);
    const customerMessage =
      'Sorry, that bay was just booked by someone else. Your card hold has been released — please choose another time.';
    await notifyOwnerBookingFailure({
      severity: 'boot',
      stage: 'Bay was already booked/blocked when this VIP banked-hours booking completed',
      customerMessage,
      customerName: d.customerName,
      customerEmail: d.customerEmail,
      customerPhone: d.customerPhone,
      location: d.location,
      date: d.bookingDate,
      startTime: d.startTime,
      endTime: d.endTime,
      bays: d.simulatorName ? [d.simulatorName] : [],
      paymentMethod: 'Banked hours (VIP surcharge)'
    });
    return { success: false, conflict: true, error: customerMessage };
  }

  const { data: created, error } = await db
    .from('bookings')
    .insert({
      simulator_id: d.simulatorId,
      simulator_name: d.simulatorName,
      location: d.location,
      customer_id: d.customerId || null,
      customer_name: d.customerName,
      customer_email: d.customerEmail,
      customer_phone: d.customerPhone,
      booking_date: d.bookingDate,
      start_time: d.startTime,
      end_time: d.endTime,
      duration_hours: d.durationHours,
      total_cost: d.surcharge || 0,
      number_of_players: d.playerCount || 1,
      payment_method: 'banked_hours',
      payment_status: 'authorized',
      status: 'confirmed',
      notes: d.notes || '',
      check_in_status: 'not_arrived',
      stripe_payment_id: paymentIntentId
    })
    .select()
    .single();
  if (error) {
    const { data: now } = await db.from('bookings').select('*').eq('stripe_payment_id', paymentIntentId);
    if (now && now.length > 0) return { success: true, bookings: now, alreadyProcessed: true };
    await notifyOwnerBookingFailure({
      severity: 'error',
      stage: 'A VIP banked-hours booking could not be saved to the database',
      customerMessage: 'VIP banked-hours booking failed to save.',
      internal: `${(error as any)?.code || ''} ${(error as any)?.message || ''}`.trim(),
      customerName: d.customerName,
      customerEmail: d.customerEmail,
      customerPhone: d.customerPhone,
      location: d.location,
      date: d.bookingDate,
      startTime: d.startTime,
      endTime: d.endTime,
      bays: d.simulatorName ? [d.simulatorName] : [],
      paymentMethod: 'Banked hours (VIP surcharge)'
    });
    throw error;
  }

  // Debit the banked hours now that the booking exists.
  await applyDebitPlan(db, {
    email: d.customerEmail,
    userId: d.customerId || null,
    location: d.location,
    plan: d.debitPlan || [],
    bookingId: created.id,
    stripePaymentId: paymentIntentId,
    note: `Booked ${d.simulatorName} ${d.bookingDate} ${d.startTime} (VIP)`
  });

  await notifyOwnerNewBooking({
    kind: 'VIP banked hours',
    customerName: d.customerName,
    customerEmail: d.customerEmail,
    customerPhone: d.customerPhone,
    location: d.location,
    date: d.bookingDate,
    startTime: d.startTime,
    endTime: d.endTime,
    bays: d.simulatorName ? [d.simulatorName] : [],
    players: d.playerCount,
    total: created.total_cost,
    paymentMethod: 'Banked hours',
    notes: d.notes
  });

  return { success: true, bookings: [created] };
}

async function releaseHold(stripe: Stripe, paymentIntentId: string) {
  try {
    await stripe.paymentIntents.cancel(paymentIntentId);
  } catch (err) {
    console.error('Failed to release hold:', (err as any).message);
  }
}

const LOCATION_LABELS: Record<string, string> = {
  vadnais_heights: 'Vadnais Heights',
  burnsville: 'Burnsville'
};

function prettyLocation(loc?: string | null): string {
  if (!loc) return 'Unknown location';
  return LOCATION_LABELS[loc] || loc;
}

function prettyTime(t?: string | null): string {
  if (!t || typeof t !== 'string' || !t.includes(':')) return String(t ?? '');
  const [h, m] = t.split(':');
  const hours = Number(h);
  const minutes = Number(m);
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return t;
  const period = hours >= 12 ? 'PM' : 'AM';
  const hours12 = hours % 12 || 12;
  return `${hours12}:${String(minutes).padStart(2, '0')} ${period}`;
}

// Early-days internal alert: email the owner whenever a new booking is created,
// so they can keep an eye on activity while the app is young. Best-effort only —
// wrapped so an email hiccup can never fail the booking itself. The recipient is
// overridable via OWNER_NOTIFY_EMAIL; leave it unset to disable these alerts.
async function notifyOwnerNewBooking(summary: {
  kind: string;
  customerName?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  location?: string | null;
  date?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  bays?: string[];
  players?: number | null;
  total?: number | null;
  paymentMethod?: string | null;
  notes?: string | null;
}): Promise<void> {
  try {
    // Per-booking SUCCESS alerts are OFF for now — the owner asked to be emailed
    // only when a booking FAILS or a customer is booted (see
    // notifyOwnerBookingFailure). Flip these back on later with no redeploy by
    // setting the OWNER_NOTIFY_ON_SUCCESS secret to any value.
    if (!Deno.env.get('OWNER_NOTIFY_ON_SUCCESS')) return;

    const to = Deno.env.get('OWNER_NOTIFY_EMAIL') ?? 'bradley@elementindoorgolf.com';
    // Lesson bookings also notify Brandon's lessons inbox.
    const lessonTo = Deno.env.get('LESSON_NOTIFY_EMAIL') ?? 'lessons@sigettegolf.com';
    const recipients = Array.from(
      new Set([to, summary.kind === 'lesson' ? lessonTo : null].filter(Boolean) as string[])
    );
    if (recipients.length === 0) return;

    const loc = prettyLocation(summary.location);
    const when = `${summary.date ?? ''} · ${prettyTime(summary.startTime)} – ${prettyTime(summary.endTime)}`;
    const bays = summary.bays && summary.bays.length ? summary.bays.join(', ') : '—';
    const total =
      typeof summary.total === 'number' && !Number.isNaN(summary.total)
        ? `$${summary.total.toFixed(2)}`
        : '—';

    const row = (label: string, value: string) =>
      `<tr><td style="padding:4px 12px 4px 0;color:#64748b;white-space:nowrap;">${label}</td>` +
      `<td style="padding:4px 0;color:#0f172a;font-weight:600;">${value}</td></tr>`;

    const body = `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;">
        <h2 style="color:#2d5567;margin:0 0 4px;">New booking (${summary.kind})</h2>
        <p style="color:#64748b;margin:0 0 16px;">${loc}</p>
        <table style="border-collapse:collapse;font-size:14px;">
          ${row('Customer', summary.customerName || '—')}
          ${row('Email', summary.customerEmail || '—')}
          ${row('Phone', summary.customerPhone || '—')}
          ${row('When', when)}
          ${row('Bay(s)', bays)}
          ${row('Players', summary.players != null ? String(summary.players) : '—')}
          ${row('Payment', summary.paymentMethod || '—')}
          ${row('Total', total)}
          ${summary.notes ? row('Notes', summary.notes) : ''}
        </table>
      </div>`;

    // A lesson that actually landed on a date/time still needs a bay assigned,
    // so make that the headline. (A lesson with no scheduled time — all banked —
    // has nothing to assign yet, so it keeps the normal subject.)
    const needsBay = summary.kind === 'lesson' && !!summary.date;
    const subject = needsBay
      ? `Assign a bay — lesson booked · ${summary.customerName || 'guest'} · ${loc} · ${summary.date}`
      : `New booking — ${summary.customerName || 'guest'} · ${loc} · ${summary.date ?? ''}`;

    for (const recipient of recipients) {
      const result = await sendEmail({
        from_name: 'Element Bookings',
        to: recipient,
        subject,
        body
      });
      if (result.error) console.error('Owner booking alert failed:', recipient, result.error);
    }
  } catch (err) {
    console.error('Owner booking alert threw:', (err as any).message);
  }
}

// Failure/boot alert: email the owner whenever an online booking is turned away
// AFTER the customer tried to book — a bay that was taken/blocked in the window
// between selection and payment ("charged then booted"), a race double-book, or
// any system error that stops the reservation from being created. Best-effort
// and fully wrapped so it can never affect the booking/refund flow itself.
// Recipient = OWNER_NOTIFY_EMAIL (defaults to bradley@elementindoorgolf.com).
async function notifyOwnerBookingFailure(detail: {
  // 'boot'  = customer turned away (bay no longer available; card hold released)
  // 'error' = system/DB error prevented the booking (card hold released)
  severity: 'boot' | 'error';
  stage: string;
  customerMessage: string;
  internal?: string;
  customerName?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  location?: string | null;
  date?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  bays?: string[];
  paymentMethod?: string | null;
}): Promise<void> {
  try {
    const to = Deno.env.get('OWNER_NOTIFY_EMAIL') ?? 'bradley@elementindoorgolf.com';
    if (!to) return;

    const isBoot = detail.severity === 'boot';
    const accent = isBoot ? '#b45309' : '#dc2626';
    const headline = isBoot
      ? 'A customer was booted from a reservation'
      : 'A booking failed to go through';
    const loc = prettyLocation(detail.location);
    const when =
      detail.date || detail.startTime
        ? `${detail.date ?? ''} · ${prettyTime(detail.startTime)} – ${prettyTime(detail.endTime)}`
        : '—';
    const bays = detail.bays && detail.bays.length ? detail.bays.join(', ') : '—';

    const row = (label: string, value: string) =>
      `<tr><td style="padding:4px 12px 4px 0;color:#64748b;white-space:nowrap;vertical-align:top;">${label}</td>` +
      `<td style="padding:4px 0;color:#0f172a;font-weight:600;">${value}</td></tr>`;

    const body = `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;">
        <div style="background:${accent};color:#fff;padding:12px 16px;border-radius:8px 8px 0 0;">
          <h2 style="margin:0;font-size:18px;">${isBoot ? '⚠️' : '🚨'} ${headline}</h2>
        </div>
        <div style="border:1px solid #e2e8f0;border-top:none;border-radius:0 0 8px 8px;padding:16px;">
          <p style="color:#64748b;margin:0 0 12px;">${loc} · the card hold (if any) was automatically released, so the customer was not charged.</p>
          <table style="border-collapse:collapse;font-size:14px;">
            ${row('What happened', detail.stage)}
            ${row('Customer', detail.customerName || '—')}
            ${row('Email', detail.customerEmail || '—')}
            ${row('Phone', detail.customerPhone || '—')}
            ${row('Requested', when)}
            ${row('Bay(s)', bays)}
            ${detail.paymentMethod ? row('Payment', detail.paymentMethod) : ''}
            ${row('Message shown to customer', detail.customerMessage)}
            ${detail.internal ? row('Technical detail', `<span style="font-family:monospace;font-weight:400;">${detail.internal}</span>`) : ''}
          </table>
          <p style="color:#94a3b8;font-size:12px;margin:14px 0 0;">You may want to reach out to the customer to help them rebook.</p>
        </div>
      </div>`;

    const subject = `${isBoot ? '⚠️ Customer booted' : '🚨 Booking failed'} — ${detail.customerName || 'guest'} · ${loc}${detail.date ? ' · ' + detail.date : ''}`;

    const result = await sendEmail({ from_name: 'Element Alerts', to, subject, body });
    if (result.error) console.error('Owner failure alert failed:', to, result.error);
  } catch (err) {
    console.error('Owner failure alert threw:', (err as any).message);
  }
}
