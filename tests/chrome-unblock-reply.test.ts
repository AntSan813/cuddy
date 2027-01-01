/**
 * The hub's half of Reply & Unblock: what the Side Panel's Now strip reads of a session
 * (summarizeSession's statusAt, statusMessage, turnCount and the transcript's
 * own to-dos), a screenshot the user attaches to a reply (decodeReplyImage,
 * task.reply, thread.reply, and the attachment route's type), and Reply &
 * Unblock (task.unblock_reply): saved and unblocked in cuddy.db first, then
 * sent through the single explicit-Send helper, never past a prompt.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { Worker } from "worker_threads";
import { startServer } from "../src/commands/ui";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { summarizeSession } from "../src/core/chrome-session-summary";
import { decodeReplyImage, feedbackRootDir, formatUnblockReplyPrompt, MAX_UNBLOCK_REPLY_CHARS } from "../src/core/chrome-feedback";
import { chromeAttachmentPath, MAX_REPLY_IMAGE_BYTES, type ChromeTaskSummary } from "../src/core/chrome-protocol";
import { ensureChromeToken } from "../src/core/chrome-token";
import { resetDbPath, setDbPath } from "../src/core/db";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject, registerWorkspace } from "../src/core/registry";
import type { Session } from "../src/core/sessions";
import { blockTask, createTask, getTask, unblockTaskWithReply } from "../src/core/tasks";
import { createTicket, type Ticket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { ExtSocket } from "./chrome-socket";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const b64 = (b: Buffer) => b.toString("base64");

describe("the Now strip's facts: summarizeSession", () => {
  const session = (over: Partial<Session> = {}): Session =>
    ({
      key: "hc:t4",
      run: null,
      terminal: {
        ref: { machine: null, id: "t4" },
        state: "live",
        status: "working",
        blockedKind: null,
        message: null,
        statusAt: 1_700_000_000_000,
        app: "claude-code",
        turn: 7,
        pid: 1,
        foregroundPid: 1,
        foreground: null,
        startedAt: 1,
        cwd: "/ws/app/a",
        labels: {},
        exitCode: null,
        exitReason: null,
        exitSignal: null,
        finishedAt: null,
      },
      attach: null,
      harness: "claude",
      machine: null,
      folder: "/ws/app/a",
      ticket: null,
      role: null,
      project: "app",
      reach: "reachable",
      lost: false,
      chat: null,
      ...over,
    }) as Session;
  const chatWith = (items: { text: string; state: "done" | "current" | "waiting" }[]) =>
    ({ todo: { done: items.filter((i) => i.state === "done").length, total: items.length, current: items.find((i) => i.state === "current")?.text ?? null, items } }) as Session["chat"];

  test("when its state changed and its turns come from its terminal; with no to-do list there are no transcript to-dos", () => {
    const s = summarizeSession(session(), "dev-server");
    expect([s.statusAt, s.turnCount, s.statusMessage]).toEqual([1_700_000_000_000, 7, null]);
    expect("transcriptTodos" in s).toBe(false);
  });

  test("its own to-do list, read only, in its order; what it is doing is hc's message, else the step in progress", () => {
    const chat = chatWith([
      { text: "Read the spec", state: "done" },
      { text: "Wire the strip", state: "current" },
      { text: "Write tests", state: "waiting" },
    ]);
    const s = summarizeSession(session({ chat }), "dev-server");
    expect(s.transcriptTodos).toEqual([
      { content: "Read the spec", status: "completed" },
      { content: "Wire the strip", status: "in_progress" },
      { content: "Write tests", status: "pending" },
    ]);
    expect(s.statusMessage).toBe("Wire the strip");
    const withMessage = summarizeSession(session({ chat, terminal: { ...session().terminal!, message: "Running bun test" } }), "dev-server");
    expect(withMessage.statusMessage).toBe("Running bun test");
  });

  test("a session with no terminal: nothing to count from", () => {
    const s = summarizeSession(session({ terminal: null }), "dev-server");
    expect([s.statusAt, s.turnCount, s.statusMessage]).toEqual([null, null, null]);
  });
});

describe("a reply's attached screenshot: decodeReplyImage", () => {
  test("PNG, JPEG and WebP by their bytes; none attached is none; a data URL's prefix is dropped", () => {
    expect(decodeReplyImage({ imageBase64: b64(PNG), imageMime: "image/png" })).toEqual({ bytes: PNG, mime: "image/png" });
    expect(decodeReplyImage({ imageBase64: `data:image/jpeg;base64,${b64(JPEG)}`, imageMime: "image/jpeg" })?.mime).toBe("image/jpeg");
    expect(decodeReplyImage({ imageBase64: b64(WEBP), imageMime: "image/webp" })?.bytes.equals(WEBP)).toBe(true);
    expect(decodeReplyImage({})).toBeNull();
  });

  test("refused, saying why: another type (GIF, SVG), bytes that are not the type named, not base64, empty, over 8 MB", () => {
    const refusal = (image: { imageBase64?: string; imageMime?: string }) => {
      try {
        decodeReplyImage(image);
        return null;
      } catch (err) {
        return (err as { code?: string; message: string }).code === "INVALID_IMAGE" ? (err as Error).message : `wrong error: ${String(err)}`;
      }
    };
    expect(refusal({ imageBase64: b64(PNG), imageMime: "image/gif" })).toContain("PNG, JPEG or WebP");
    expect(refusal({ imageBase64: b64(Buffer.from("<svg/>")), imageMime: "image/svg+xml" })).toContain("PNG, JPEG or WebP");
    expect(refusal({ imageBase64: b64(JPEG), imageMime: "image/png" })).toBe("The screenshot's bytes are not a PNG image.");
    expect(refusal({ imageBase64: "not base64!", imageMime: "image/png" })).toContain("not base64");
    expect(refusal({ imageBase64: "", imageMime: "image/png" })).toContain("empty");
    expect(refusal({ imageBase64: b64(PNG) })).toContain("PNG, JPEG or WebP");
    const huge = Buffer.concat([PNG, Buffer.alloc(MAX_REPLY_IMAGE_BYTES)]);
    expect(refusal({ imageBase64: b64(huge), imageMime: "image/png" })).toBe("The screenshot is over the 8 MB limit.");
  });

  test("the line Reply & Unblock types: the task, the reply on one line and cut, the screenshot, and where to read it all", () => {
    const task = { id: "tsk-abc123", title: "Ask about\nthe API", ticketSlug: "app-7" };
    const line = formatUnblockReplyPrompt(task, "Use the v2\n\nendpoint", "/x/reply-shot.png");
    expect(line).toBe(
      'Your blocked task tsk-abc123 [app-7] "Ask about the API" is unblocked — the user\'s reply: "Use the v2 endpoint". They attached a screenshot: /x/reply-shot.png. Read it all with `cuddy task view tsk-abc123`, then carry on.',
    );
    expect(line).not.toContain("\n");
    expect(formatUnblockReplyPrompt(task, "x".repeat(MAX_UNBLOCK_REPLY_CHARS + 50), null)).toContain(`"${"x".repeat(MAX_UNBLOCK_REPLY_CHARS - 1)}…"`);
  });
});

describe("Reply & Unblock in cuddy.db: unblockTaskWithReply, one write transaction", () => {
  let dbPath: string;
  let ticket: Ticket;
  beforeEach(() => {
    dbPath = join(tmpDir(), "cuddy.db");
    setDbPath(dbPath);
    ticket = createTicket({ project: "app", title: "Weekly planner", status: "in_progress" });
  });
  afterEach(() => {
    resetDbPath();
    cleanupTmpDirs();
  });
  const blockedTask = () => blockTask(createTask({ ticketSlug: ticket.slug, title: "Which API version?", source: "agent" }).id, "v1 or v2?");
  const refusal = (fn: () => unknown) => {
    try {
      fn();
      return null;
    } catch (err) {
      return [(err as { code?: string }).code, (err as Error).message];
    }
  };

  test("saves his reply and clears the block together; pressed again, refused with nothing written", () => {
    const task = blockedTask();
    const done = unblockTaskWithReply(task.id, { body: "  Use v2  ", attachments: [{ kind: "screenshot", relPath: "x-shot-abc123/reply-shot.png" }] });
    expect(done.blockedReason).toBeNull();
    expect(done.messages).toMatchObject([{ author: "user", body: "Use v2", attachments: [{ kind: "screenshot" }] }]);
    expect(refusal(() => unblockTaskWithReply(task.id, { body: "Use v2" }))).toEqual(["TASK_NOT_BLOCKED", `Task ${task.id} is not blocked.`]);
    expect(refusal(() => unblockTaskWithReply("tsk-000000", { body: "x" }))?.[0]).toBe("TASK_NOT_FOUND");
    expect(refusal(() => unblockTaskWithReply(blockedTask().id, { body: "  " }))?.[0]).toBe("INVALID_TASK");
    expect(getTask(task.id)!.messages).toHaveLength(1);
  });

  test("hubs on connections of their own pressing at the same moment: exactly one saves, every other is refused, one message", async () => {
    const task = blockedTask();
    const hubs = 6;
    const startLine = new SharedArrayBuffer(8);
    const line = new Int32Array(startLine);
    const workers = Array.from({ length: hubs }, () => new Worker(new URL("./unblock-race-worker.ts", import.meta.url).pathname, { workerData: { dbPath, taskId: task.id, body: "Use v2", startLine } }));
    const outcomes = Promise.all(
      workers.map((w) => new Promise<{ saved: boolean; code?: string }>((resolve, reject) => (w.once("message", resolve), w.once("error", reject)))),
    );
    while (Atomics.load(line, 1) < hubs) await Bun.sleep(5);
    Atomics.store(line, 0, 1);
    Atomics.notify(line, 0);
    const results = await outcomes;
    await Promise.all(workers.map((w) => w.terminate()));
    expect(results.filter((r) => r.saved)).toHaveLength(1);
    expect(results.filter((r) => !r.saved).map((r) => r.code)).toEqual(Array(hubs - 1).fill("TASK_NOT_BLOCKED"));
    expect(getTask(task.id)).toMatchObject({ blockedReason: null, messages: [{ author: "user", body: "Use v2" }] });
  }, 30_000);
});

describe("over the socket: reply screenshots and Reply & Unblock", () => {
  let savedHome: string | undefined;
  let standins: Standins;
  let web: WebContext;
  let server: ReturnType<typeof startServer>;
  let ext: ExtSocket;
  let token: string;
  let ticket: Ticket;
  let base: string;

  beforeEach(async () => {
    savedHome = process.env.CUDDY_HOME;
    const home = tmpDir();
    process.env.CUDDY_HOME = home;
    setDbPath(join(home, ".cuddy", "cuddy.db"));
    setUserConfigPath(join(home, ".cuddy", "config.yaml"));
    setLogPath(join(home, ".cuddy", "logs"));
    token = ensureChromeToken();
    const repo = tmpDir();
    writeFileSync(
      join(repo, "cuddy.yaml"),
      `project:\n  name: app\n  workspaces_dir: ${tmpDir()}\n  base_branch: main\n  max_workspaces: 10\nservices:\n  web:\n    path: .\n    start: bun start\n    port: 3000\n    addressable: true\n`,
    );
    registerProject("app", repo);
    const wsDir = tmpDir();
    ticket = createTicket({ project: "app", title: "Weekly planner", status: "in_progress" });
    registerWorkspace("app", repo, { dir: wsDir, branch: "feat-planner", index: 0, created_at: new Date().toISOString(), ticket_id: ticket.id, slug: "feat-planner", ports: { web: 30401 } });
    standins = makeStandins({
      hc: {
        terminals: [
          { address: "t3", argv: ["env", "--", "claude"], cwd: "/ws/other", status: { state: "blocked", kind: "permission", app: "claude-code", msg: "Approve rm?" } },
          { address: "t4", argv: ["env", "--", "claude"], cwd: wsDir, status: { state: "idle", app: "claude-code" } },
          { address: "t5", argv: ["env", "--", "claude"], cwd: "/ws/helper", status: { state: "idle", app: "claude-code" } },
        ],
        screens: { t3: "Allow command? [y/n]\n", t4: "> ready\n", t5: "> ready\n" },
      },
    });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({ backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } }, openTranscripts: () => null, tidy: { doctor: () => [] }, supervising: true, regions: regionsNow });
    server = startServer(0, "127.0.0.1", () => web);
    base = `http://127.0.0.1:${server.port}`;
    ext = new ExtSocket(server.port);
    await ext.hello(token);
  });

  afterEach(() => {
    ext.close();
    server.stop(true);
    web.stop();
    resetUserConfigPath();
    resetLogPath();
    if (savedHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedHome;
    cleanupTmpDirs();
  });

  const sends = () => standins.calls("hc").filter((c) => typeof c.sent === "string");
  const blocked = (over: { sessionId?: string } = {}) => {
    const t = createTask({ ticketSlug: ticket.slug, title: "Which API version?", source: "agent", ...over });
    return blockTask(t.id, "Which API version should the planner call?");
  };
  const shot = async (task: Pick<ChromeTaskSummary, "id" | "messages">, at = -1) => {
    const m = task.messages.at(at)!;
    return fetch(`${base}${chromeAttachmentPath(task.id, m.id, m.attachments!.length - 1)}`, { headers: { Authorization: `Bearer ${token}` } });
  };

  test("task.reply with a screenshot saves it on the message as a screenshot, served as its own type; a refused one saves nothing and says why", async () => {
    const task = createTask({ ticketSlug: ticket.slug, title: "Fix the header" });
    const png = await ext.request("task.reply", { taskId: task.id, body: "Like this", imageBase64: b64(PNG), imageMime: "image/png" }, "task.mutation.result");
    expect(png.ok).toBe(true);
    expect(png.task.messages.at(-1)).toMatchObject({ author: "user", body: "Like this", attachments: [{ kind: "screenshot" }] });
    expect(png.task.messages.at(-1).attachments[0].relPath).toMatch(/^\d[\w.-]*-shot-[0-9a-f]{6}\/reply-shot\.png$/);
    const served = await shot(png.task);
    expect([served.status, served.headers.get("content-type")]).toEqual([200, "image/png"]);
    expect(Buffer.from(await served.arrayBuffer()).equals(PNG)).toBe(true);

    const jpeg = await ext.request("task.reply", { taskId: task.id, body: "And this", imageBase64: b64(JPEG), imageMime: "image/jpeg" }, "task.mutation.result");
    expect((await shot(jpeg.task)).headers.get("content-type")).toBe("image/jpeg");

    const refused = await ext.request("task.reply", { taskId: task.id, body: "Bad", imageBase64: b64(JPEG), imageMime: "image/png" }, "task.mutation.result");
    expect(refused).toMatchObject({ ok: false, error: "The screenshot's bytes are not a PNG image." });
    const half = await ext.request("task.reply", { taskId: task.id, body: "Half", imageBase64: b64(PNG) }, "task.mutation.result");
    expect(half).toMatchObject({ ok: false, error: "task.reply: imageBase64 and imageMime go together, both strings." });
    expect(getTask(task.id)!.messages.map((m) => m.body)).toEqual(["Like this", "And this"]);
    expect(sends()).toEqual([]);
  });

  test("Reply & Unblock: saved with its screenshot and unblocked at once, then sent to the ticket's one live agent as one line; a second press is refused, sending nothing", async () => {
    const task = blocked();
    const res = await ext.request("task.unblock_reply", { taskId: task.id, body: "Use v2", imageBase64: b64(PNG), imageMime: "image/png" }, "task.unblock_reply.result");
    expect(res).toMatchObject({ ok: true, delivery: "sent", task: { id: task.id, blockedReason: null } });
    expect(res.message).toBeUndefined();
    const saved = getTask(task.id)!;
    expect(saved.blockedReason).toBeNull();
    expect(saved.messages.at(-1)).toMatchObject({ author: "user", body: "Use v2", attachments: [{ kind: "screenshot" }] });
    const shotPath = join(feedbackRootDir(), saved.messages.at(-1)!.attachments![0]!.relPath);
    expect(existsSync(shotPath)).toBe(true);
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ to: "t4" });
    expect(sends()[0]!.sent).toBe(formatUnblockReplyPrompt(saved, "Use v2", shotPath));
    // Every panel hears it unblocked.
    await ext.latest("threads.updated", (m) => (m.tasks as ChromeTaskSummary[]).some((t) => t.id === task.id && t.blockedReason === null));

    const again = await ext.request("task.unblock_reply", { taskId: task.id, body: "Use v2" }, "task.unblock_reply.result");
    expect(again).toMatchObject({ ok: false, error: `Task ${task.id} is not blocked.` });
    expect(sends()).toHaveLength(1);
    expect(getTask(task.id)!.messages).toHaveLength(1);
  });

  test("Reply & Unblock to a session waiting on a prompt: saved and unblocked, never typed past it", async () => {
    const task = blocked({ sessionId: "hc:t3" });
    const res = await ext.request("task.unblock_reply", { taskId: task.id, body: "Go ahead" }, "task.unblock_reply.result");
    expect(res).toMatchObject({ ok: true, delivery: "blocked", task: { blockedReason: null } });
    expect(res.message).toContain("Saved and unblocked, not sent");
    expect(sends()).toEqual([]);
  });

  test("Reply & Unblock with no session to tell: saved and unblocked, and said so; the session the panel names wins over the task's", async () => {
    const other = createTicket({ project: "app", title: "No workspace" });
    const lonely = blockTask(createTask({ ticketSlug: other.slug, title: "Lonely", source: "agent" }).id, "Stuck");
    const res = await ext.request("task.unblock_reply", { taskId: lonely.id, body: "Here" }, "task.unblock_reply.result");
    expect(res).toMatchObject({ ok: true, delivery: "no_session", task: { blockedReason: null } });
    expect(res.message).toContain("cuddy task view");

    const named = blocked({ sessionId: "hc:t3" });
    const toT4 = await ext.request("task.unblock_reply", { taskId: named.id, body: "Via t4", sessionId: "hc:t4" }, "task.unblock_reply.result");
    expect(toT4).toMatchObject({ ok: true, delivery: "sent" });
    expect(sends().map((c) => c.to)).toEqual(["t4"]);

    const gone = blocked({ sessionId: "hc:t9" });
    expect(await ext.request("task.unblock_reply", { taskId: gone.id, body: "Anyone?" }, "task.unblock_reply.result")).toMatchObject({ ok: true, delivery: "gone" });
    expect(sends()).toHaveLength(1);
  });

  test("Reply & Unblock on a task another session blocked on goes to that session, not the workspace's agent", async () => {
    // t4 is the workspace's agent, the one live agent on its ticket; t5, elsewhere, blocked on this task.
    const task = blocked({ sessionId: "hc:t5" });
    const res = await ext.request("task.unblock_reply", { taskId: task.id, body: "Use v2" }, "task.unblock_reply.result");
    expect(res).toMatchObject({ ok: true, delivery: "sent", task: { blockedReason: null } });
    expect(sends().map((c) => c.to)).toEqual(["t5"]);
  });

  test("Reply & Unblock refusals write nothing: malformed, no such task, a screenshot that isn't one, a screenshot on a task no longer blocked", async () => {
    const captures = () => (existsSync(feedbackRootDir()) ? readdirSync(feedbackRootDir()) : []);
    expect(await ext.request("task.unblock_reply", { taskId: "", body: "x" }, "task.unblock_reply.result")).toMatchObject({ ok: false, error: expect.stringContaining("requires non-empty taskId and body") });
    expect((await ext.request("task.unblock_reply", { taskId: "tsk-000000", body: "x", imageBase64: b64(PNG), imageMime: "image/png" }, "task.unblock_reply.result")).error).toContain('No task "tsk-000000"');
    const task = blocked();
    const bad = await ext.request("task.unblock_reply", { taskId: task.id, body: "x", imageBase64: b64(PNG), imageMime: "image/gif" }, "task.unblock_reply.result");
    expect(bad.ok).toBe(false);
    expect(getTask(task.id)).toMatchObject({ blockedReason: "Which API version should the planner call?", messages: [] });
    expect(captures()).toEqual([]);
    // Its agent unblocked it first: his reply and its screenshot are refused, the screenshot's folder gone with them.
    const first = await ext.request("task.unblock_reply", { taskId: task.id, body: "Use v2" }, "task.unblock_reply.result");
    expect(first.ok).toBe(true);
    const late = await ext.request("task.unblock_reply", { taskId: task.id, body: "Late", imageBase64: b64(PNG), imageMime: "image/png" }, "task.unblock_reply.result");
    expect(late).toMatchObject({ ok: false, error: `Task ${task.id} is not blocked.` });
    expect(captures()).toEqual([]);
    expect(getTask(task.id)!.messages.map((m) => m.body)).toEqual(["Use v2"]);
    expect(sends()).toHaveLength(1);
  });

  test("thread.reply with a screenshot: kept on the reply beside the page's captures, named in its brief", async () => {
    const thread = (await web.chrome.createNoteThread({ body: "A note", ticketSlug: ticket.slug }, {})).thread;
    const res = await ext.request(
      "thread.reply",
      { threadId: thread.id, body: "See attached", sessionId: "hc:t4", imageBase64: b64(WEBP), imageMime: "image/webp" },
      "thread.reply.result",
    );
    expect(res.status).toBe("sent");
    const reply = res.thread.messages.at(-1);
    expect(reply).toMatchObject({ author: "user", body: "See attached", attachments: [{ kind: "screenshot" }] });
    expect(reply.attachments[0].relPath).toMatch(/-reply-[0-9a-f]{6}\/reply-shot\.webp$/);
    expect(readFileSync(res.briefPath, "utf8")).toContain("Screenshot the user attached:");
    const served = await shot({ id: thread.id, messages: res.thread.messages });
    expect([served.status, served.headers.get("content-type")]).toEqual([200, "image/webp"]);

    const refused = await ext.request("thread.reply", { threadId: thread.id, body: "Bad", sessionId: "hc:t4", imageBase64: "AAAA", imageMime: "image/webp" }, "thread.reply.result");
    expect(refused).toMatchObject({ status: "error", message: "The screenshot's bytes are not a WEBP image." });
  });
});
