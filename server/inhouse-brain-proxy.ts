// In-house: the "brain" MCP server a bot's engine starts on each turn (stdio JSON-RPC). Env, set by the harness:
//   OMB_BRAIN_DIR  the brain's folder;  OMB_BOT_ID / OMB_BOT_NAME  who signs each commit;
//   OMB_BRAIN_EMAIL_DOMAINS  the company's own email domains a lesson may name;  OMB_PACKS_DIR  installed packs' tools;
//   OMB_BRAIN_RULES_LOCKED=1  Rules/ is people-only;  OMB_BRAIN_ACTIVITY  the file the bot's reads and writes are noted in.
import { brainMcp, type JsonRpc } from "./inhouse-brain-mcp.ts";
import { readStdioLines } from "./stdio-lines.ts";

const handle = brainMcp(process.env);
const send = (msg: JsonRpc) => process.stdout.write(`${JSON.stringify(msg)}\n`);

readStdioLines(process.stdin, (line) => {
  if (!line.trim()) return;
  let msg: JsonRpc;
  try { msg = JSON.parse(line) as JsonRpc; } catch { return; }
  void handle(msg).then((reply) => { if (reply) send(reply); }, (error: unknown) => {
    if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
  });
}, () => process.exit(0));
