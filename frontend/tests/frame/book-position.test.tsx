import type { Root } from "react-dom/client";
import type { FoliateView } from "@/lib/panes/book/foliate-view";
import plainUrl from "../fixtures/plain.epub?url";
import plainPdfUrl from "../fixtures/plain.pdf?url";
import { chooseTheme, drawBook, drawn, sections, trackMounted } from "./book-pane-fixture";

const { fetchBook, fetchNote } = vi.hoisted(() => ({ fetchBook: vi.fn(), fetchNote: vi.fn() }));
vi.mock("@/lib/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/core/api")>()),
  fetchBook,
  fetchNote,
}));

let mounted: { root: Root; container: HTMLElement } | null = null;
trackMounted((next) => {
  mounted = next;
});

/** The literature note as the vault holds it, with a place in it. */
function noteAt(cfi: string): string {
  return `---\nid: one\nreading: ${cfi}\n---\n# Plain\n`;
}

/**
 * The view the pane's own effect builds, once it has built it and the book has a place.
 * With `place`, waits until the reported place contains it.
 */
async function viewIn(container: HTMLElement, place = ""): Promise<FoliateView> {
  return vi.waitFor(
    () => {
      const view = container.querySelector("foliate-view") as FoliateView | null;
      expect(view?.lastLocation).toBeTruthy();
      if (place) expect(view?.lastLocation?.cfi).toContain(place);
      return view as FoliateView;
    },
    { timeout: 10_000 },
  );
}

describe("the place in a scrolled book", () => {
  afterEach(() => {
    mounted?.root.unmount();
    mounted?.container.remove();
    mounted = null;
    localStorage.clear();
  });

  it("reports the place a scroll reaches, and a reopen lands in the same paragraph", async () => {
    chooseTheme("light", "poel");
    const moved: string[] = [];
    const { container } = await drawBook("", plainUrl, (place) => moved.push(place.cfi));
    // A pane that holds a screen of the chapter and not all of it, so there is
    // a scroll to make. A pane too short to hold a line reports no visible range.
    container.style.cssText = "width: 1200px; height: 700px;";
    const view = await viewIn(container);
    await vi.waitFor(() => expect(sections.length).toBeGreaterThan(0), { timeout: 10_000 });
    await drawn();
    const before = view.lastLocation?.cfi;

    view.renderer?.next(91);

    // The scroll is reported as it lands, with the place it reached.
    await vi.waitFor(() => expect(moved.length).toBeGreaterThan(0), { timeout: 5_000 });
    const [cfi] = moved;
    expect(cfi).not.toBe(before);

    mounted?.root.unmount();
    mounted?.container.remove();
    mounted = null;
    const reopened = await drawBook(noteAt(cfi ?? ""), plainUrl);
    // A reopen first reports the section start, then the stored place once the book
    // lands on it, so wait for that place rather than read the first report.
    const again = await viewIn(reopened.container, "/4[para]");
    // The same paragraph and not the same character: the reopen lands on the
    // start of the paragraph the scroll reached, which is where the place says.
    expect(cfi).toContain("/4[para]");
    expect(again.lastLocation?.cfi).toContain("/4[para]");
  }, 30_000);

  it("scrolls the text on j, pressed in the book, and reports the place", async () => {
    chooseTheme("light", "poel");
    const moved: string[] = [];
    const { container } = await drawBook("", plainUrl, (place) => moved.push(place.cfi));
    container.style.cssText = "width: 1200px; height: 700px;";
    const view = await viewIn(container);
    await vi.waitFor(() => expect(sections.length).toBeGreaterThan(0), { timeout: 10_000 });
    await drawn();
    const before = view.lastLocation?.cfi;
    const doc = sections.at(-1) as Document;

    doc.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));

    await vi.waitFor(() => expect(moved.length).toBeGreaterThan(0), { timeout: 5_000 });
    expect(moved.at(-1)).not.toBe(before);
  }, 30_000);
});

describe("the zoom of a book", () => {
  afterEach(() => {
    mounted?.root.unmount();
    mounted?.container.remove();
    mounted = null;
    localStorage.clear();
  });

  const button = (container: HTMLElement, label: string) =>
    container.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement;
  const readout = (container: HTMLElement) =>
    container.querySelector("[data-zoom] [aria-live]")?.textContent;
  /** The width of the page on screen, its iframe being scaled with the zoom. */
  const pageWidth = (view: FoliateView) => {
    const frame = view.renderer?.getContents?.()[0]?.doc.defaultView?.frameElement;
    return frame?.getBoundingClientRect().width ?? 0;
  };
  const fontSize = (doc: Document) =>
    Number.parseFloat((doc.defaultView as Window).getComputedStyle(doc.body).fontSize);

  it("sets a flowing book's text larger, keeps the place and writes none", async () => {
    chooseTheme("light", "poel");
    const moved: string[] = [];
    const { container } = await drawBook("", plainUrl, (place) => moved.push(place.cfi));
    container.style.cssText = "width: 1200px; height: 700px;";
    const view = await viewIn(container);
    await vi.waitFor(() => expect(sections.length).toBeGreaterThan(0), { timeout: 10_000 });
    await drawn();
    view.renderer?.next(91);
    await vi.waitFor(() => expect(moved.length).toBeGreaterThan(0), { timeout: 5_000 });
    const place = moved.at(-1);
    const doc = sections.at(-1) as Document;
    const before = fontSize(doc);

    button(container, "Zoom in").click();
    await vi.waitFor(() => expect(readout(container)).toBe("110%"));
    button(container, "Zoom in").click();

    await vi.waitFor(() => expect(readout(container)).toBe("125%"));
    await vi.waitFor(() => expect(fontSize(doc)).toBeCloseTo(before * 1.25, 1));
    await drawn();
    // The paginator re-anchors on the paragraph it showed, and an anchor is no turn to write.
    expect.soft(moved.at(-1)).toBe(place);
    expect.soft(view.lastLocation?.cfi).toContain("/4[para]");
    expect.soft(JSON.parse(localStorage.getItem("kasten.zoom.1") ?? "{}")).toEqual({
      "20 Literature/Plain.md": 125,
    });
  }, 30_000);

  it("zooms a pdf's page past the pane, and opens it again at that zoom", async () => {
    chooseTheme("light", "poel");
    const { container } = await drawBook("", plainPdfUrl);
    const view = await viewIn(container);
    await drawn();
    const fitted = pageWidth(view);

    button(container, "Zoom in").click();
    await vi.waitFor(() => expect(readout(container)).toBe("125%"));
    button(container, "Zoom in").click();

    await vi.waitFor(() => expect(readout(container)).toBe("150%"));
    await vi.waitFor(() => expect(pageWidth(view)).toBeCloseTo(fitted * 1.5, 0));
    // The page is taller than the pane now, and the pane scrolls to reach the rest of it.
    const renderer = view.renderer as HTMLElement;
    expect(renderer.scrollHeight).toBeGreaterThan(renderer.clientHeight);

    mounted?.root.unmount();
    mounted?.container.remove();
    mounted = null;
    const reopened = await drawBook("", plainPdfUrl);
    const again = await viewIn(reopened.container);
    await drawn();

    expect.soft(readout(reopened.container)).toBe("150%");
    await vi.waitFor(() => expect(pageWidth(again)).toBeCloseTo(fitted * 1.5, 0));
  }, 30_000);
});
