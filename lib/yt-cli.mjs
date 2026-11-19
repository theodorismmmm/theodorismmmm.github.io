import { handleYt } from "./yt-proxy.mjs";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const result = await handleYt(request);
process.stdout.write(JSON.stringify(result));
