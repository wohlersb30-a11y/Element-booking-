import React from "react";
import { useAuth } from "@/lib/SupabaseAuthContext";
import { Button } from "@/components/ui/button";
import { LogOut } from "lucide-react";

// Reusable "Sign Out" control. The app's Layout nav (which had the only real
// sign-out button) is never actually rendered, so the admin screens had no way
// to log out — this gives every page that mounts it a working one. Calling
// logout() clears the Supabase session; the auth context then re-renders the
// app to the login screen on its own, so no manual redirect is needed.
export default function SignOutButton({ className = "", variant = "outline" }) {
  const { logout } = useAuth();

  const handleClick = async () => {
    if (!window.confirm("Sign out of Element Indoor Golf?")) return;
    try {
      await logout();
    } catch (err) {
      console.error("Sign out failed:", err);
      alert("Sign out failed. Please try again.");
    }
  };

  return (
    <Button
      onClick={handleClick}
      variant={variant}
      className={`h-12 px-4 border-slate-300 text-slate-700 hover:bg-slate-100 ${className}`}
    >
      <LogOut className="w-5 h-5 mr-2" />
      Sign Out
    </Button>
  );
}
