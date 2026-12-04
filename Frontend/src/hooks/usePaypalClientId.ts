import { useEffect, useState } from "react";
import { getPaymentConfig } from "../services/user/billingSub.service";

// The PayPal client id the buttons are loaded with. It comes from the server so
// it always matches the server's PayPal app; VITE_PAYPAL_CLIENT_ID is only a
// fallback. undefined = still loading, null = PayPal is not set up.
export function usePaypalClientId() {
  const [clientId, setClientId] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const fallback = import.meta.env.VITE_PAYPAL_CLIENT_ID || null;
    getPaymentConfig()
      .then((config) => setClientId(config.paypalClientId || fallback))
      .catch(() => setClientId(fallback));
  }, []);
  return clientId;
}
