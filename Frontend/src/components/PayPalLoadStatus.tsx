import { usePayPalScriptReducer } from "@paypal/react-paypal-js";

// Goes inside <PayPalScriptProvider>. Without it, a PayPal script that fails to
// load (for example a client id PayPal rejects) leaves an empty space.
export default function PayPalLoadStatus() {
  const [{ isPending, isRejected }] = usePayPalScriptReducer();
  if (isPending) return <p role="status" className="text-sm text-gray-500">Loading PayPal…</p>;
  if (isRejected) {
    return (
      <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">
        PayPal could not be loaded. Please pay by card, or try again in a few minutes.
      </p>
    );
  }
  return null;
}
