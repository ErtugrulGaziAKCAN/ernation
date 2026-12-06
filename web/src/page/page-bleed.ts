import { useEffect } from "react";

/**
 * How far the page frame reaches past the text column on each side, as CSS variables on the frame
 * (`--db-bleed-start`, `--db-bleed-end`; `--db-bleed-pad`: the frame's own end padding). An inline
 * table or board scrolls across that empty space (Notion's way) while its first column stays in line
 * with the text (editor.css). Kept current through the frame's and the column's size changes.
 */
export function usePageBleed(frame: HTMLElement | null): void {
  useEffect(() => {
    if (!frame) return;
    const measure = () => {
      const column = frame.querySelector<HTMLElement>(":scope > .page-column");
      if (!column) return;
      const f = frame.getBoundingClientRect();
      const c = column.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(frame).paddingRight) || 0;
      frame.style.setProperty(
        "--db-bleed-start",
        `${Math.max(0, Math.round(c.left - f.left))}px`,
      );
      frame.style.setProperty(
        "--db-bleed-end",
        `${Math.max(0, Math.round(f.right - c.right))}px`,
      );
      frame.style.setProperty("--db-bleed-pad", `${Math.round(pad)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    const column = frame.querySelector(":scope > .page-column");
    if (column) observer.observe(column);
    return () => observer.disconnect();
  }, [frame]);
}
