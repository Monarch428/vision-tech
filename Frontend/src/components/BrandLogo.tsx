import logo from "../assets/logo.png";

// The logo file has wide empty margins, so it is drawn larger than its box and
// the box crops them; otherwise the wordmark looks tiny. `width` is in pixels.
export default function BrandLogo({ width = 240 }: { width?: number }) {
  const height = width * 0.66;
  return (
    <div className="flex flex-col items-center leading-none">
      <span className="block overflow-hidden" style={{ width, height: height * 0.45 }}>
        <img src={logo} alt="newVISIONtech" className="max-w-none" style={{ width, height, marginTop: -height * 0.19 }} />
      </span>
      <span className="font-semibold uppercase tracking-[0.32em] text-emerald-700" style={{ fontSize: width * 0.075 }}>Essentials</span>
    </div>
  );
}
