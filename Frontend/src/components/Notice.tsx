// An inline message shown next to the action it is about, in place of a
// browser alert() popup. Errors are announced to screen readers immediately,
// confirmations politely.
export type NoticeState = { type: "error" | "success"; text: string } | null;

export default function Notice({ notice, onDismiss, className = "" }: {
  notice: NoticeState;
  onDismiss: () => void;
  className?: string;
}) {
  if (!notice) return null;
  const error = notice.type === "error";
  return (
    <div
      role={error ? "alert" : "status"}
      className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
        error ? "border-red-200 bg-red-50 text-red-800" : "border-green-200 bg-green-50 text-green-800"
      } ${className}`}
    >
      <p>{notice.text}</p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss message"
        className="shrink-0 rounded px-1 font-semibold leading-none opacity-70 hover:opacity-100"
      >
        ×
      </button>
    </div>
  );
}
