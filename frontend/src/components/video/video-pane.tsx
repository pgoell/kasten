import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { VideoDetails } from "@/components/video/video-details";
import { VideoShield } from "@/components/video/video-shield";
import { VideoTakes } from "@/components/video/video-takes";
import { type TranscriptHandle, VideoTranscript } from "@/components/video/video-transcript";
import { fetchNote } from "@/lib/core/api";
import { noteName } from "@/lib/notes/links/note-path";
import { readField } from "@/lib/notes/text/note-frontmatter";
import { useFullScreen } from "@/lib/panes/video/use-full-screen";
import { useVideoPlayer } from "@/lib/panes/video/use-video-player";
import { noteVideos, PLAYER, playerUrl, watchedAt } from "@/lib/panes/video/video";
import { noteChapters, watchUrl } from "@/lib/panes/video/video-notes";
import type { Passage } from "@/lib/takes/highlight";
import type { EditorCommands } from "@/lib/ui/keys/key-bindings";
import { heldModifier, leaderAction, leaderPrefix } from "@/lib/ui/keys/leader-keys";
import { beginLeader, paneOpener } from "@/lib/ui/keys/which-key";

interface VideoPaneProps {
  /** The note holding the link. The pane reads it and never writes to it. */
  note: string;
  /** What a leader sequence reaches. The same object every other pane is given. */
  commands: EditorCommands;
  /** Raised when the pane this sits in has been moved to. See `Editor`. */
  focusSignal?: number;
  /**
   * Raised when `<leader>v` was pressed in the note this plays for.
   *
   * A counter and not a boolean, the way `focusSignal` is one: what the key
   * means is "again", and a boolean has nothing to say the second time.
   */
  playSignal?: number;
  /**
   * Called with where the player stopped. The pane cannot write it, since the note is another buffer.
   * The route writes it where an open note can take it.
   */
  onWatched: (id: string, seconds: number, leaving?: boolean) => void;
  /** Whether the recent notes list of the take toast includes archived notes. */
  archive: boolean;
  /** Write a take from the transcript into this note (the route's guarded `takeHighlight`). Answers the anchor id, or null. */
  onTake: (passage: Passage) => Promise<string | null>;
  /** Raised by a time button in the note: seek to `seconds`. A counter in `signal`, as `playSignal` is. */
  seekSignal?: { seconds: number; signal: number; id?: string };
  /** A click or tap on the shield: tell the layout this pane has the focus (the frame's own click never reaches it). */
  onFocus?: () => void;
}

/** The note's `speaker` read as a name, the link brackets and quotes it may carry off, else `author`. */
function speakerOf(text: string | undefined, author: string | undefined): string | undefined {
  const value = text === undefined ? undefined : readField(text, "speaker");
  return value?.replace(/\[\[|\]\]|["']/g, "").trim() || author;
}

/**
 * The video a note is about, playing beside the note. The note is the source of truth and this
 * never writes to it. The read shares the editor's query, so it fetches nothing new.
 */
export function VideoPane({
  note,
  commands,
  focusSignal,
  playSignal,
  onWatched,
  archive,
  onTake,
  seekSignal,
  onFocus,
}: VideoPaneProps) {
  const panel = useRef<HTMLElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  /** The player box, the frame with the shield over it: what goes full screen. */
  const box = useRef<HTMLDivElement>(null);
  const transcript = useRef<TranscriptHandle>(null);
  const { full, canFull, toggleFull, exitThen, refocus } = useFullScreen(box, panel);
  /** Which of the note's videos is in the frame, by position in the note. */
  const [index, setIndex] = useState(0);
  /** Whether the pane shows the video view: the big player beside the transcript. */
  const [view, setView] = useState(false);
  /** The keys of an unfinished leader sequence, starting with the space. */
  const [pending, setPending] = useState("");
  // Esc leaving full screen sends the page no key, so a leader started there
  // would still be waiting, unseen, for the next key. It is dropped instead.
  useEffect(() => {
    if (!full) setPending("");
  }, [full]);

  const { data: text, isPending } = useQuery({
    queryKey: ["note", note],
    queryFn: () => fetchNote(note),
  });

  const videos = useMemo(() => (text === undefined ? [] : noteVideos(text)), [text]);
  const chapters = useMemo(() => (text === undefined ? [] : noteChapters(text)), [text]);
  // Clamped rather than reset: a note edited while you watch can lose the link
  // you are three videos past, and landing on the last one beats landing on
  // nothing. `index` is only ever moved by `n` and `p`.
  const id = videos[Math.min(index, videos.length - 1)];
  const { at, running, detail, report, seek, skip, togglePlayer, muted, volumeBy, toggleMute } =
    useVideoPlayer({
      id,
      frame,
      onWatched,
      playSignal,
      seekSignal,
      // A time for another of the note's videos switches to it, at that second. A
      // video the note does not link is none of this pane's business.
      onOtherVideo: (other, seconds) => {
        const at = videos.indexOf(other);
        if (at === -1) return;
        report();
        askedStart.current = { id: other, seconds };
        setIndex(at);
      },
    });

  /**
   * The frame's URL, held rather than recomputed: the position is written back into the note, so a
   * derived URL would remount the frame on each write.
   */
  const opened = useRef<{ id: string; url: string; start: number | undefined }>(null);
  /** A second asked for by a switch to this video, which its next open takes in place of the remembered one. */
  const askedStart = useRef<{ id: string; seconds: number }>(null);
  function frameSource(): string | null {
    if (id === undefined || text === undefined) return opened.current?.url ?? null;
    const kept = watchedAt(text, id);
    // A player not run or moved since it opened takes a second written after the note was read:
    // the keepalive of the page before a reload lands after this page's read (#2202).
    const was = opened.current;
    const follows = was?.id === id && was.start === at && !running && kept !== was.start;
    if (was?.id !== id || follows) {
      const asked = askedStart.current;
      const start = asked?.id === id ? asked.seconds : kept;
      askedStart.current = null;
      opened.current = {
        id,
        url: playerUrl(id, start),
        start: asked?.id === id ? undefined : start,
      };
    }
    return opened.current?.url ?? null;
  }
  const source = frameSource();

  // On the way out as well as on every stop: closing the pane is the other way
  // a session ends, and the position would otherwise be the one from the last
  // pause rather than where you actually left off.
  useEffect(() => report, [report]);

  // A freshly focused pane is handed a raised signal and takes the cursor, the
  // way the image pane and the exam pane do. It has to: the pane holds no
  // CodeMirror, so without this the keys would keep going to whichever pane the
  // browser last left the cursor in.
  useEffect(() => {
    if (focusSignal) panel.current?.focus();
  }, [focusSignal]);

  /** A seek from a control in the pane. The cursor goes back to the pane, as a tap on the count does. */
  function seekAndFocus(seconds: number) {
    seek(seconds);
    panel.current?.focus();
  }

  /** Move to another of the note's videos, wrapping at either end. */
  function step(by: number) {
    report();
    setIndex((was) => (was + by) % Math.max(videos.length, 1));
  }

  // Its own leader read, not `useLeader`: full screen skips the panel and ends
  // before a sequence runs. Nothing else is bound: there is nothing here to
  // operate, the player owning every key that reaches it.
  function feedLeader(event: React.KeyboardEvent) {
    const sequence = pending + event.key;
    const wanted = sequence.slice(1);
    const run = leaderAction(wanted, commands);
    // A leader key can be more than one letter, so a sequence that still
    // prefixes one waits for the rest instead of being dropped.
    setPending(!run && leaderPrefix(wanted) ? sequence : "");
    if (!run) return;
    event.preventDefault();
    // Typed blind in full screen, a sequence would open its picker or move
    // the focus to a pane the browser is not drawing, and the next keys
    // would land there unseen. So full screen ends first, and the command runs once it has.
    if (full) exitThen(run);
    else run();
  }

  function startLeader(event: React.KeyboardEvent) {
    event.preventDefault();
    // Full screen, the which-key panel would open outside the box, where the
    // browser does not draw it, so the pane keeps the sequence itself and it
    // runs typed blind.
    if (!full && beginLeader(paneOpener(commands))) return;
    setPending(" ");
  }

  // The note's other videos on `n` and `p`, a lecture at a time: bare letters
  // because there is nothing else in this pane to type, and the same pair the
  // todo pane steps its list with. The video's own keys are bare for the same reason.
  // `j` and `l` seek from the second the pane holds, not from the player,
  // which would answer a little late. Up and down by 5, as on YouTube, and `m`
  // to mute; nothing in the pane or the leader takes these.
  function bareKeys(): Map<string, () => void> {
    const keys = new Map([
      ["n", () => step(1)],
      ["p", () => step(videos.length - 1)],
    ]);
    if (source === null) return keys;
    keys.set("k", togglePlayer).set("m", toggleMute);
    keys.set("j", () => skip(-10)).set("l", () => skip(10));
    keys.set("ArrowUp", () => volumeBy(5)).set("ArrowDown", () => volumeBy(-5));
    if (canFull) keys.set("f", toggleFull);
    return keys;
  }

  function onKeyDown(event: React.KeyboardEvent) {
    const { key } = event;

    // A modifier holds itself down before the key it is held for arrives, and
    // a pending sequence that read it as a key would drop the sequence there.
    if (heldModifier(key)) return;
    if (pending) return feedLeader(event);
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (key === " ") return startLeader(event);

    const run = bareKeys().get(key);
    if (run) {
      event.preventDefault();
      run();
      return;
    }
    // `y` is only the view's, and a Take answering no (no selection) leaves the key to the browser.
    if (key === "y" && view && transcript.current?.take()) event.preventDefault();
  }

  /** The player box, or the line saying why there is none. */
  function player() {
    return source === null ? (
      <p role="status" className="px-1 py-2 text-k-13 text-k-muted">
        {isPending ? "Reading the note" : "No video linked in this note"}
      </p>
    ) : (
      // Capped to the pane's height as well as its width: the body is a size
      // container, so 70% of its height is the most a player may take, and
      // the rest is left for the title, the chapters and the line under them.
      // Full screen, the browser's own rules make the box fill the screen
      // whatever its classes say, and the frame fills the box.
      <div
        ref={box}
        data-video-box
        tabIndex={-1}
        className="relative mx-auto aspect-video w-[min(100%,calc(70cqh*16/9))] shrink-0 outline-none"
      >
        <iframe
          ref={frame}
          // Keyed on the URL so a note that changes which video it links gets
          // a new frame rather than a stale player told to load another one.
          key={source}
          src={source}
          title="video"
          // The subscription the effect above listens for. It goes on load
          // rather than on mount: a frame that has not finished loading has a
          // `contentWindow` that drops what it is sent.
          onLoad={() =>
            frame.current?.contentWindow?.postMessage(
              JSON.stringify({ event: "listening", channel: "widget" }),
              PLAYER,
            )
          }
          // Fullscreen is the one thing worth handing over: a talk followed
          // properly is watched full width and paused back to the notes.
          // Autoplay is handed over for the shield: a tap on it is a script
          // call into a cross-origin frame, which the frame honours only when
          // it is delegated autoplay. The URL carries no `autoplay=1`, so
          // nothing starts on its own. Nothing else is granted: no camera, no
          // clipboard.
          allow="autoplay; fullscreen; picture-in-picture"
          allowFullScreen
          className="absolute inset-0 h-full w-full border-0"
        />
        <VideoShield
          running={running}
          onPress={() => {
            togglePlayer();
            refocus();
            onFocus?.();
          }}
        />
        {full && (
          // The header is outside the box and off screen now, and a phone
          // has no Esc, so the way out sits on the player itself. After the
          // shield so it lies over it, and out of the focus as the shield is.
          <button
            type="button"
            tabIndex={-1}
            onPointerDown={(event) => event.preventDefault()}
            onClick={toggleFull}
            className="absolute top-2 right-2 cursor-pointer rounded-[var(--k-radius-4)] bg-k-ink/70 px-2 py-1 font-sans text-k-12 text-k-paper pointer-coarse:min-h-11"
          >
            Exit full screen
          </button>
        )}
      </div>
    );
  }

  return (
    <section
      ref={panel}
      data-video-pane
      // Focusable but out of the tab order, the way every other pane holds the
      // cursor.
      tabIndex={-1}
      onKeyDown={onKeyDown}
      aria-label="video"
      className="@container/pane flex h-full flex-col bg-k-bg font-sans outline-none"
    >
      <header className="flex items-center gap-3 border-b border-k-rule px-3 py-1">
        <span className="shrink-0 text-k-12 uppercase text-k-muted">VIDEO</span>
        <span
          className="min-w-0 flex-1 truncate font-mono text-k-13 text-k-ink"
          title={id === undefined ? undefined : `${PLAYER}/watch?v=${id}`}
        >
          {id === undefined ? "" : `youtube.com/watch?v=${id}`}
        </span>
        {videos.length > 1 && (
          // Only once there is something to step through. A note with one video
          // saying "1/1" is a number that answers a question nobody asked.
          // A button because a phone has no `n`: a tap is the next video, and
          // the wrap is what reaches the ones behind. The cursor goes back to
          // the pane, or the leader's space would press the button again.
          // Out of the tab order for the same reason: the keyboard has `n`.
          <button
            type="button"
            tabIndex={-1}
            aria-label="next video"
            onClick={() => {
              step(1);
              panel.current?.focus();
            }}
            className="shrink-0 cursor-pointer text-k-12 uppercase text-k-muted pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          >
            {Math.min(index, videos.length - 1) + 1}/{videos.length}
          </button>
        )}
        {id !== undefined && (
          <>
            <button
              type="button"
              aria-pressed={view}
              onClick={() => {
                setView((was) => !was);
                panel.current?.focus();
              }}
              className={`ml-auto shrink-0 cursor-pointer whitespace-nowrap font-sans text-k-12 pointer-coarse:min-h-11 ${
                view
                  ? "rounded-[var(--k-radius-4)] bg-k-accent-wash px-2 text-k-ink"
                  : "text-k-link hover:text-k-accent"
              }`}
            >
              Video view
            </button>
            {source !== null && (
              // The touch way to the sound: the shield covers YouTube's slider, and a phone has no `m`.
              <button
                type="button"
                onClick={() => {
                  toggleMute();
                  panel.current?.focus();
                }}
                className="shrink-0 cursor-pointer whitespace-nowrap font-sans text-k-12 text-k-link hover:text-k-accent pointer-coarse:min-h-11"
              >
                {muted ? "Unmute" : "Mute"}
              </button>
            )}
            {canFull && (
              // The focus goes back to the pane at once, so a refused request
              // does not leave the leader's space pressing this button; a
              // granted one moves it into the box.
              <button
                type="button"
                aria-pressed={full}
                onClick={() => {
                  toggleFull();
                  panel.current?.focus();
                }}
                className="shrink-0 cursor-pointer whitespace-nowrap font-sans text-k-12 text-k-link hover:text-k-accent pointer-coarse:min-h-11"
              >
                Full screen
              </button>
            )}
            <a
              href={watchUrl(id, at)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center whitespace-nowrap font-sans text-k-12 text-k-link hover:text-k-accent pointer-coarse:min-h-11"
            >
              Open on YouTube
            </a>
          </>
        )}
      </header>

      {/*
        The same path to the frame in both modes, so the view only changes classes
        and the frame keeps its place: the transcript is a sibling after the player
        column, not a wrapper around it.
      */}
      <div
        className={
          view
            ? "flex min-h-0 flex-1 flex-col overflow-y-auto [container-type:size] @3xl/pane:flex-row @3xl/pane:overflow-hidden"
            : "flex min-h-0 flex-1 flex-col overflow-y-auto [container-type:size]"
        }
      >
        <div
          className={
            view
              ? "flex shrink-0 flex-col gap-3 p-3 @3xl/pane:w-3/5 @3xl/pane:overflow-y-auto"
              : "flex flex-col gap-3 p-2"
          }
        >
          {player()}
          {source !== null && id !== undefined && (
            <>
              <VideoDetails
                title={detail?.title ?? noteName(note)}
                speaker={speakerOf(text, detail?.author)}
                chapters={chapters}
                at={at}
                onSeek={seekAndFocus}
              />
              <p className="px-3 font-sans text-k-12 text-k-muted">
                Your place is kept in the note's <code className="font-mono">watching</code> field
                when you pause.
              </p>
            </>
          )}
          {view && id !== undefined && text !== undefined && (
            <div className="mt-3 flex flex-col gap-1">
              <h3 className="px-3 text-k-12 uppercase text-k-muted">Taken from this video</h3>
              <VideoTakes text={text} id={id} onSeek={seekAndFocus} />
            </div>
          )}
        </div>
        {view && id !== undefined && text !== undefined && (
          // Stacked, the column keeps its own height (85% of the body, which is a
          // size container) and its list scrolls inside it; beside the player it
          // is the row's height and may shrink with it.
          <div className="flex min-h-0 shrink-0 h-[85cqh] flex-col border-t border-k-rule @3xl/pane:h-auto @3xl/pane:w-2/5 @3xl/pane:shrink @3xl/pane:border-t-0 @3xl/pane:border-l">
            <VideoTranscript
              key={`${note}:${id}`}
              note={note}
              id={id}
              text={text}
              second={at}
              archive={archive}
              onTake={onTake}
              onSeek={seekAndFocus}
              handle={transcript}
            />
          </div>
        )}
      </div>
    </section>
  );
}
