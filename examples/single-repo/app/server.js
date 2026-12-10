import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const envFile = (() => {
  try {
    return readFileSync("/run/app.env", "utf8");
  } catch {
    return "";
  }
})();
const apiUrl = (/^API_URL=(.*)$/m.exec(envFile)?.[1] ?? "(unset)").trim();

createServer((request, res) => {
  if (request.url !== "/") {
    res.writeHead(404).end();
    return;
  }
  const message = readFileSync(new URL("./message.txt", import.meta.url), "utf8").trim();
  res.writeHead(200, { "content-type": "text/plain" });
  res.end(`${message} (API_URL=${apiUrl})\n`);
}).listen(3000, () => console.log("listening on :3000"));
