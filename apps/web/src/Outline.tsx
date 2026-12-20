import type { Editor } from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface Heading {
  pos: number;
  level: number;
  text: string;
}

const MIN_HEADINGS = 3;
const REREAD_MS = 200;
const RAIL_WIDTH = 192;
// Just under the sticky bar, so the heading that was scrolled to counts as the current one.
const READING_LINE_PX = 72;

function readHeadings(editor: Editor): Heading[] {
  const headings: Heading[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "heading" && node.textContent.trim()) headings.push({ pos, level: node.attrs.level as number, text: node.textContent.trim() });
  });
  return headings;
}

// Long pages need a way around. Beside the page where there's room, and behind a button in the page's bar where there
// isn't, because a button floating over the page covers what's under it.
export function PageOutline({ editor }: { editor: Editor }) {
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [activePos, setActivePos] = useState<number | null>(null);
  const [roomForRail, setRoomForRail] = useState(false);
  const [open, setOpen] = useState(false);
  const [slot, setSlot] = useState<Element | null>(null);
  const menu = useRef<HTMLElement>(null);
  const headingsRef = useRef(headings);
  headingsRef.current = headings;

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reread = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setHeadings(readHeadings(editor)), REREAD_MS);
    };
    setHeadings(readHeadings(editor));
    editor.on("update", reread);
    return () => {
      clearTimeout(timer);
      editor.off("update", reread);
    };
  }, [editor]);

  const shown = headings.length >= MIN_HEADINGS;

  useEffect(() => {
    if (!shown) return;
    const scroller = editor.view.dom.closest<HTMLElement>(".page");
    const content = editor.view.dom.closest<HTMLElement>(".page-content");
    if (!scroller || !content) return;
    setSlot(scroller.querySelector(".page-bar-outline"));
    const measure = () => setRoomForRail((scroller.clientWidth - content.offsetWidth) / 2 >= RAIL_WIDTH);
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    observer.observe(content);
    measure();
    let frame = 0;
    const track = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const top = scroller.getBoundingClientRect().top;
        let current: number | null = null;
        for (const heading of headingsRef.current) {
          const element = editor.view.nodeDOM(heading.pos);
          if (!(element instanceof HTMLElement) || element.getBoundingClientRect().top - top > READING_LINE_PX) break;
          current = heading.pos;
        }
        setActivePos(current);
      });
    };
    scroller.addEventListener("scroll", track, { passive: true });
    track();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", track);
    };
  }, [editor, shown]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  if (!shown) return null;

  const jump = (heading: Heading) => {
    const element = editor.view.nodeDOM(heading.pos);
    if (element instanceof HTMLElement) element.scrollIntoView({ block: "start" });
    setOpen(false);
  };

  const list = (
    <ul>
      {headings.map((heading) => (
        <li key={heading.pos} style={{ paddingLeft: (heading.level - 1) * 12 }}>
          <button type="button" className={heading.pos === activePos ? "current" : undefined} aria-current={heading.pos === activePos ? "location" : undefined} onClick={() => jump(heading)}>
            {heading.text}
          </button>
        </li>
      ))}
    </ul>
  );

  if (roomForRail) {
    return (
      <nav className="outline outline-rail" aria-label="Page outline">
        {list}
      </nav>
    );
  }
  if (!slot) return null;
  return createPortal(
    <nav ref={menu} className="outline outline-menu" aria-label="Page outline">
      <button type="button" className="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
        Outline
      </button>
      {open && list}
    </nav>,
    slot,
  );
}
