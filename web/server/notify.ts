// Desktop notifications for the two moments you should not miss: a permission
// request, and a turn that ended with a question for you.
//
// The title and body travel as argv to an AppleScript handler that reads
// `item 1 of argv` and `item 2 of argv`, never through string concatenation,
// so quotes and backslashes in a message cannot break the script.
import { execFile } from "node:child_process";

const SCRIPT = ["on run argv", "  display notification (item 2 of argv) with title (item 1 of argv)", "end run"].join("\n");
// A notification is never worth a stuck child.
const NOTIFY_TIMEOUT_MS = 5_000;

// FOREMAN_NOTIFY=0 silences notifications; tests set it.
export function notificationsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FOREMAN_NOTIFY !== "0";
}

export function notify(title: string, body: string): void {
  if (!notificationsEnabled()) return;
  try {
    const child = execFile(
      "osascript",
      ["-e", SCRIPT, title, body],
      { timeout: NOTIFY_TIMEOUT_MS, killSignal: "SIGKILL" },
      () => {
        /* a notification that fails is not worth reporting */
      },
    );
    child.on("error", () => {});
    child.unref();
  } catch {
    /* no osascript, no notifications: the dashboard still works */
  }
}