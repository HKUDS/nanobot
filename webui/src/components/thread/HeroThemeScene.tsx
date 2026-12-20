/**
 * Declarative decorative layers for animated hero theme backgrounds (Paper light drift and
 * Sunset layered clouds passing behind/between mountain ridges). Visibility, asset loading,
 * and motion are gated purely in CSS (`theme-styles.css`) so non-hero views, inactive styles,
 * forced-colors mode, and `prefers-reduced-motion: reduce` incur zero animation or image cost.
 */
export function HeroThemeScene() {
  return (
    <div className="theme-hero-scene" aria-hidden="true" data-theme-hero-scene="">
      <span className="theme-hero-layer theme-paper-beam" />
      <span className="theme-hero-layer theme-paper-glow" />
      <span className="theme-hero-layer theme-sunset-glow" />
      <span className="theme-hero-layer theme-sunset-clouds theme-sunset-clouds-high" />
      <span className="theme-hero-layer theme-sunset-ridge theme-sunset-ridge-far" />
      <span className="theme-hero-layer theme-sunset-clouds theme-sunset-clouds-valley" />
      <span className="theme-hero-layer theme-sunset-ridge theme-sunset-ridge-near" />
    </div>
  );
}
