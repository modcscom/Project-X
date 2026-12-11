import fs from "node:fs";
import { buildLayout } from "./src/shared/layout.ts";

const files = [
  ["远端", "C:\\Users\\Administrator\\Doubao\\chats\\2026-12-10\\new-chat-1\\tmp-card-remote.json"],
  ["本地", "C:\\Users\\Administrator\\Doubao\\chats\\2026-12-10\\new-chat-1\\tmp-card-local2.json"],
];

for (const [label, p] of files) {
  const raw = fs.readFileSync(p as string, "utf8").replace(/^\uFEFF/, "");
  const card = JSON.parse(raw);
  const layout = buildLayout(card);
  const dist = layout.pages.map((pg: any) => pg.blocks.length).join("/");
  console.log(`${label}: 页数 ${layout.pages.length}  段分布 ${dist}  digits=${card.studentInfo?.studentNumberDigits}`);
  const second = layout.pages[1];
  if (second) {
    console.log(`   第2页段: ` + second.blocks.map((b: any) => `${b.blockId}:${Math.round(b.rect?.y ?? b.y ?? 0)}..${Math.round((b.rect?.y ?? b.y ?? 0) + (b.rect?.h ?? b.h ?? 0))}`).join(" | "));
  }
}
