import {
  keepZoom,
  keptZoom,
  PAGE_ZOOMS,
  TEXT_ZOOMS,
  ZOOM_KEY,
  zoomStep,
} from "@/components/books/book-zoom";

afterEach(() => localStorage.removeItem(ZOOM_KEY));

describe("the zoom a file is read at", () => {
  it("opens a file this browser keeps nothing for at 100", () => {
    expect(keptZoom("20 Literature/DDIA.md")).toBe(100);
  });

  it("keeps a zoom per file, and drops the entry of a file put back to 100", () => {
    keepZoom("20 Literature/DDIA.md", 150);
    keepZoom("papers/attention.pdf", 75);

    expect.soft(keptZoom("20 Literature/DDIA.md")).toBe(150);
    expect.soft(keptZoom("papers/attention.pdf")).toBe(75);

    keepZoom("20 Literature/DDIA.md", 100);

    expect(JSON.parse(localStorage.getItem(ZOOM_KEY) ?? "{}")).toEqual({
      "papers/attention.pdf": 75,
    });
  });

  it("reads 100 out of a value that is not a zoom, and holds a kept one to 50 to 300", () => {
    localStorage.setItem(ZOOM_KEY, JSON.stringify({ a: "big", b: 900, c: 10 }));

    expect.soft(keptZoom("a")).toBe(100);
    expect.soft(keptZoom("b")).toBe(300);
    expect.soft(keptZoom("c")).toBe(50);

    localStorage.setItem(ZOOM_KEY, "not json");

    expect(keptZoom("a")).toBe(100);
  });
});

describe("the zoom keys", () => {
  it("step up on + and =, down on -, and back to 100 on 0", () => {
    expect.soft(zoomStep("+", 100, TEXT_ZOOMS)).toBe(110);
    expect.soft(zoomStep("=", 100, PAGE_ZOOMS)).toBe(125);
    expect.soft(zoomStep("-", 100, TEXT_ZOOMS)).toBe(90);
    expect.soft(zoomStep("0", 150, TEXT_ZOOMS)).toBe(100);
  });

  it("step on from a zoom between two steps, and answer undefined at an end", () => {
    expect.soft(zoomStep("+", 137, PAGE_ZOOMS)).toBe(150);
    expect.soft(zoomStep("-", 137, PAGE_ZOOMS)).toBe(125);
    expect.soft(zoomStep("+", 200, TEXT_ZOOMS)).toBeUndefined();
    expect.soft(zoomStep("-", 50, PAGE_ZOOMS)).toBeUndefined();
    expect.soft(zoomStep("0", 100, PAGE_ZOOMS)).toBeUndefined();
  });

  it("answers null for any other key", () => {
    expect(zoomStep("j", 100, TEXT_ZOOMS)).toBeNull();
  });
});
