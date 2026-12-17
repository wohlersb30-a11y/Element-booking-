import React, { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { supabase } from "@/lib/supabaseClient";
import { Card, CardContent } from "@/components/ui/card";
import { MapPin, Building2, Trophy, GraduationCap, CheckCircle2, ArrowDown } from "lucide-react";
import { motion } from "framer-motion";

export default function LocationSelector({ selectedLocation, onChange }) {
  const navigate = useNavigate();
  // Per-location "League Sign Up" URLs, set by admins in the dashboard. Absence
  // (or a blank value) means no League Sign Up button is shown for that location.
  const [leagueUrls, setLeagueUrls] = useState({});

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const { data } = await supabase
          .from("location_settings")
          .select("location, league_signup_url");
        if (!active || !data) return;
        const map = {};
        data.forEach((row) => {
          if (row.league_signup_url) map[row.location] = row.league_signup_url;
        });
        setLeagueUrls(map);
      } catch (e) {
        console.error("Failed to load league signup URLs:", e);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const locations = [
    {
      id: "vadnais_heights",
      name: "Book at Vadnais Heights",
      address: "4255 White Bear Parkway Suite 2100, Vadnais Heights MN 55110",
      bays: 11,
      icon: Building2
    },
    {
      id: "burnsville",
      name: "Book at Burnsville",
      address: "14314 Burnhave Drive, Burnsville MN 55306",
      bays: 12,
      icon: Building2
    }
  ];

  return (
    <Card className="bg-white/90 backdrop-blur-sm shadow-2xl border-0 overflow-hidden">
      <div className="bg-gradient-to-r from-[#2d5567] to-[#1e3a47] p-6">
        <h2 className="text-2xl sm:text-3xl font-black text-white heading-font flex items-center gap-3">
          <MapPin className="w-7 h-7" />
          Choose Your Location
        </h2>
        <p className="text-blue-50 mt-2">Select where you'd like to play</p>
      </div>
      <CardContent className="p-6">
        <div className="grid sm:grid-cols-2 gap-4">
          {locations.map((location, index) => (
            <motion.div
              key={location.id}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: index * 0.1 }}
            >
              {(() => {
                const isSelected = selectedLocation === location.id;
                return (
              <button
                onClick={() => onChange(location.id)}
                aria-pressed={isSelected}
                className={`relative w-full text-left p-6 rounded-2xl border-3 transition-all duration-300 active:scale-95 ${
                  isSelected
                    ? 'border-green-500 bg-gradient-to-br from-green-50 to-emerald-50 shadow-xl ring-2 ring-green-500/30'
                    : 'border-slate-200 hover:border-[#2d5567]/50 hover:shadow-lg bg-white'
                }`}
              >
                {isSelected && (
                  <CheckCircle2 className="absolute top-4 right-4 w-7 h-7 text-green-600" />
                )}
                <div className="flex items-start gap-4">
                  <div className={`w-14 h-14 rounded-xl flex items-center justify-center flex-shrink-0 transition-colors ${
                    isSelected
                      ? 'bg-gradient-to-br from-green-500 to-green-700'
                      : 'bg-slate-100'
                  }`}>
                    <location.icon className={`w-7 h-7 ${
                      isSelected ? 'text-white' : 'text-slate-600'
                    }`} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <h3 className="text-xl font-bold text-slate-800 mb-2 heading-font pr-8">
                      {location.name}
                    </h3>
                    <p className="text-sm text-slate-600 mb-3 leading-relaxed">
                      {location.address}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className={`px-3 py-1 rounded-full font-semibold ${
                        isSelected
                          ? 'bg-green-600 text-white'
                          : 'bg-slate-100 text-slate-700'
                      }`}>
                        {location.bays} Bays Available
                      </span>
                      {isSelected && (
                        <span className="inline-flex items-center gap-1 font-semibold text-green-700">
                          Selected — pick your date below
                          <ArrowDown className="w-4 h-4 animate-bounce" />
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </button>
                );
              })()}

              {leagueUrls[location.id] && (
                <a
                  href={leagueUrls[location.id]}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-3 w-full inline-flex items-center justify-center gap-2 h-12 px-4 rounded-xl font-bold text-white bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 shadow-lg hover:shadow-xl transition-all duration-300 active:scale-95"
                >
                  <Trophy className="w-5 h-5" />
                  League Info &amp; Registration
                </a>
              )}
            </motion.div>
          ))}
        </div>

        <button
          onClick={() => navigate("/Lessons")}
          className="mt-4 w-full inline-flex items-center justify-center gap-2 h-12 px-4 rounded-xl font-bold text-white bg-gradient-to-r from-[#2d5567] to-[#1e3a47] hover:from-[#254757] hover:to-[#16303c] shadow-lg hover:shadow-xl transition-all duration-300 active:scale-95"
        >
          <GraduationCap className="w-5 h-5" />
          Book a Lesson with Brandon
        </button>
      </CardContent>
    </Card>
  );
}