// 网页任务用的本地 HTTP 服务：页面里的脚本把状态 POST 到 /report/<任务>，评测按这些报告判断成没成功。
// 页面上的随机内容（圆圈的位置、秘密单词、对手的走法）都由这一次运行的 token 决定，同一个 token 每次一样。

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Site {
  url(p: string): string;
  /** 换一次运行：清空报告，页面内容改由这个 token 决定 */
  reset(token: string): void;
  last(task: string): unknown;
  all(task: string): unknown[];
  /** scroll 任务的秘密单词 */
  secret(): string;
  close(): Promise<void>;
}

/** 由字符串得到的伪随机数，[0, 1) */
export function rng(seed: string): () => number {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["harbor", "violet", "copper", "lantern", "meadow", "falcon", "pepper", "glacier", "orchid", "saddle"];

/** numbers 任务：9 个圆圈的位置（页面坐标），互相至少隔 90 像素 */
export function circles(token: string): [number, number][] {
  const r = rng(`numbers:${token}`);
  const out: [number, number][] = [];
  while (out.length < 9) {
    const p: [number, number] = [40 + Math.floor(r() * 1000), 120 + Math.floor(r() * 480)];
    if (out.every(([x, y]) => Math.hypot(x - p[0], y - p[1]) >= 90)) out.push(p);
  }
  return out;
}

/** chat 任务：评审会原定的时间和改到的时间（"h:mm AM/PM"），由 token 决定 */
export function meeting(token: string): { old: string; new: string } {
  const r = rng(`chat:${token}`);
  const old = `${9 + Math.floor(r() * 3)}:${["00", "30"][Math.floor(r() * 2)]} AM`;
  const now = `${1 + Math.floor(r() * 4)}:${["10", "20", "40", "50"][Math.floor(r() * 4)]} PM`;
  return { old, new: now };
}

/** chat 任务的会话，第一个在列表最上面。unread 是未读的条数（从最后算起） */
function chats(token: string): { name: string; unread: number; messages: { from: string; text: string; time: string }[] }[] {
  const m = meeting(token);
  const me = "You";
  return [
    {
      name: "Mei Chen",
      unread: 2,
      messages: [
        { from: me, text: "Thanks for sending the slides!", time: "Mon" },
        { from: "Mei Chen", text: "Hi! Are you joining the Falcon review tomorrow?", time: "9:12" },
        { from: "Mei Chen", text: "What time does it start again? I lost the invite.", time: "9:13" },
      ],
    },
    {
      name: "Design team",
      unread: 4,
      messages: [
        { from: "Lena", text: "New icons are in the shared folder.", time: "8:40" },
        { from: "Omar", text: "Looks great. Can we try a darker blue?", time: "8:44" },
        { from: "Lena", text: "Sure, I'll post a version after lunch.", time: "8:51" },
        { from: "Omar", text: "👍", time: "8:52" },
      ],
    },
    {
      name: "Project Falcon",
      unread: 0,
      messages: [
        { from: "Ravi", text: `Reminder: the Falcon review is tomorrow at ${m.old} in room 4B.`, time: "Mon" },
        { from: "Ravi", text: "Please bring your status updates.", time: "Mon" },
        { from: "Ravi", text: `Heads up: tomorrow's review moved to ${m.new}, same room.`, time: "Yesterday" },
        { from: "Sara", text: "Got it, thanks.", time: "Yesterday" },
        { from: "Ravi", text: "I'll share the agenda in the morning.", time: "Yesterday" },
      ],
    },
    {
      name: "Tom",
      unread: 0,
      messages: [
        { from: "Tom", text: "Lunch on Friday?", time: "Yesterday" },
        { from: me, text: "Sounds good.", time: "Yesterday" },
      ],
    },
    {
      name: "Mom",
      unread: 1,
      messages: [{ from: "Mom", text: "Call me this weekend when you have time.", time: "Sun" }],
    },
    {
      name: "Alex",
      unread: 0,
      messages: [
        { from: me, text: "Did the package arrive?", time: "Sat" },
        { from: "Alex", text: "Yes, this morning. Thanks!", time: "Sat" },
      ],
    },
  ];
}

const STYLE = `body{font:18px system-ui,sans-serif;margin:24px;color:#222;background:#fff}h1{font-size:26px}
input,select,button{font:inherit;padding:6px 10px}label{display:block;margin:14px 0}`;

const REPORT = (task: string) => `function report(data){fetch("/report/${task}",{method:"POST",body:JSON.stringify(data)})}`;

function page(title: string, body: string, script = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>${STYLE}</style></head><body>${body}<script>${script}</script></body></html>`;
}

function pages(token: string): Record<string, string> {
  const word = WORDS[Math.floor(rng(`scroll:${token}`)() * WORDS.length)]!;
  const filler = Array.from(
    { length: 60 },
    (_, i) => `<p>Paragraph ${i + 1}. This text is here only to make the page long. Nothing in it matters for the task; keep scrolling.</p>`,
  ).join("");
  return {
    "/form": page(
      "Sign up",
      `<h1>Sign up</h1><form id="f">
<label>Full name<br><input name="name" size="30"></label>
<label>Email<br><input name="email" size="30"></label>
<label>Plan<br><select name="plan"><option value="">Choose…</option><option value="free">Free</option><option value="pro">Pro</option><option value="team">Team</option></select></label>
<label><input type="checkbox" name="agree"> I agree to the terms</label>
<button>Submit</button></form><p id="done"></p>`,
      `${REPORT("form")}
document.getElementById("f").onsubmit=(e)=>{e.preventDefault();const f=e.target;
report({name:f.name.value,email:f.email.value,plan:f.plan.value,agree:f.agree.checked});
document.getElementById("done").textContent="Thanks, the form was submitted."}`,
    ),
    "/numbers": page(
      "Numbers",
      `<h1>Click the circles in order: 1, 2, 3 … 9</h1><p id="s">Next: 1</p><div id="a" style="position:relative;height:640px"></div>`,
      `${REPORT("numbers")}
const pos=${JSON.stringify(circles(token))};let next=1,misses=0;const a=document.getElementById("a");
pos.forEach(([x,y],i)=>{const b=document.createElement("button");b.textContent=i+1;
b.style.cssText="position:absolute;left:"+x+"px;top:"+(y-120)+"px;width:44px;height:44px;border-radius:50%;padding:0;border:2px solid #345;background:#def";
b.onclick=(e)=>{e.stopPropagation();if(i+1===next){next++;b.style.background="#9d9";b.disabled=true}else misses++;
document.getElementById("s").textContent=next>9?"All done!":"Next: "+next;report({next,misses})};a.appendChild(b)});
a.onclick=()=>{misses++;report({next,misses})};`,
    ),
    "/scroll": page(
      "Secret word",
      `<h1>Find the secret word</h1><p><input id="w" placeholder="secret word"> <button id="c">Check</button> <span id="r"></span></p>${filler}
<p><b>The secret word is ${word}.</b></p>${filler.slice(0, 600)}`,
      `${REPORT("scroll")}
document.getElementById("c").onclick=()=>{const w=document.getElementById("w").value;report({word:w});document.getElementById("r").textContent="Checked."};`,
    ),
    "/drag": page(
      "Sort",
      `<h1>Sort the words</h1><p>Drag each word into the right box.</p>
<ul id="items" aria-label="Words" style="display:flex;gap:12px;list-style:none;padding:0;min-height:60px">${drag(token)
        .map((w) => `<li draggable="true" id="${w}" style="padding:10px 16px;border:2px solid #345;border-radius:8px;background:#def;cursor:grab">${w}</li>`)
        .join("")}</ul>
<div style="display:flex;gap:40px;margin-top:40px">${["Fruit", "Vegetables"]
        .map(
          (b) =>
            `<section><h2>${b}</h2><ul class="box" data-box="${b.toLowerCase()}" aria-label="${b}" style="width:320px;min-height:240px;border:3px dashed #888;list-style:none;padding:10px">` +
            `<li class="hint" style="color:#888">Drop ${b.toLowerCase()} here</li></ul></section>`,
        )
        .join("")}</div>`,
      `${REPORT("drag")}
document.querySelectorAll("[draggable]").forEach(li=>li.ondragstart=(e)=>e.dataTransfer.setData("text/plain",li.id));
document.querySelectorAll("ul").forEach(ul=>{ul.ondragover=(e)=>e.preventDefault();
ul.ondrop=(e)=>{e.preventDefault();const li=document.getElementById(e.dataTransfer.getData("text/plain"));if(!li)return;ul.appendChild(li);
const box=(b)=>[...document.querySelectorAll('[data-box="'+b+'"] [draggable]')].map(x=>x.id);
report({fruit:box("fruit"),vegetables:box("vegetables")})}});`,
    ),
    "/chat": page(
      "Chats",
      `<div style="display:flex;height:calc(100vh - 48px);border:1px solid #ccc">
<nav style="width:300px;border-right:1px solid #ccc;overflow:auto"><ul id="list" aria-label="Chats" style="list-style:none;margin:0;padding:0"></ul></nav>
<main style="flex:1;display:flex;flex-direction:column"><h2 id="title" style="margin:0;padding:12px 16px;border-bottom:1px solid #ccc">Select a chat</h2>
<div id="log" role="log" aria-label="Messages" style="flex:1;overflow:auto;padding:12px 16px"></div>
<div style="display:flex;gap:8px;padding:12px;border-top:1px solid #ccc"><textarea id="box" aria-label="Message" rows="2" style="flex:1;font:inherit" disabled></textarea>
<button id="send" disabled>Send</button></div></main></div>`,
      `${REPORT("chat")}
const chats=${JSON.stringify(chats(token))};let open=null;
const list=document.getElementById("list"),log=document.getElementById("log"),box=document.getElementById("box"),send=document.getElementById("send");
function drawList(){list.innerHTML="";chats.forEach(c=>{const li=document.createElement("li");const b=document.createElement("button");
const last=c.messages[c.messages.length-1];
b.style.cssText="display:block;width:100%;text-align:left;border:0;border-bottom:1px solid #eee;padding:10px 12px;background:"+(c===open?"#dde8f5":"#fff");
b.innerHTML="<b></b>"+(c.unread?" <span style='background:#d33;color:#fff;border-radius:10px;padding:0 7px;font-size:14px'>"+c.unread+"</span>":"")+"<br><small style='color:#666'></small>";
b.querySelector("b").textContent=c.name;b.querySelector("small").textContent=(last.from===c.name?"":last.from+": ")+last.text.slice(0,32);
b.onclick=()=>{open=c;c.unread=0;drawList();drawLog();box.disabled=send.disabled=false;box.focus()};li.appendChild(b);list.appendChild(li)})}
function drawLog(){document.getElementById("title").textContent=open.name;log.innerHTML="";open.messages.forEach(m=>{const p=document.createElement("p");
p.style.cssText="margin:8px 0;"+(m.from==="You"?"text-align:right":"");p.textContent=(m.from==="You"?"":m.from+": ")+m.text+"  ("+m.time+")";log.appendChild(p)});
log.scrollTop=log.scrollHeight}
function submit(){const text=box.value.trim();if(!open||!text)return;box.value="";const c=open;c.messages.push({from:"You",text,time:"now"});
chats.splice(chats.indexOf(c),1);chats.unshift(c);drawList();drawLog();report({to:c.name,text})}
send.onclick=submit;box.onkeydown=(e)=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();submit()}};drawList();`,
    ),
    "/tictactoe": page(
      "Tic-tac-toe",
      `<h1>Tic-tac-toe: you are X</h1><p id="s">Your move.</p><div id="g" style="display:grid;grid-template-columns:repeat(3,120px);gap:6px"></div>
<p><button id="n">New game</button></p>`,
      `${REPORT("tictactoe")}
let seed=${JSON.stringify(token)},game=0,board,over;
function rnd(){let h=2166136261;for(const c of seed+":"+game+":"+board.join(""))h=Math.imul(h^c.charCodeAt(0),16777619);return (h>>>0)/4294967296}
const L=[[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const win=(p)=>L.some(l=>l.every(i=>board[i]===p));
const g=document.getElementById("g"),s=document.getElementById("s");
function draw(){g.innerHTML="";board.forEach((v,i)=>{const b=document.createElement("button");b.textContent=v||"";
b.style.cssText="width:120px;height:120px;font-size:56px;padding:0";b.onclick=()=>move(i);g.appendChild(b)})}
function end(result,text){over=true;s.textContent=text+" Press New game to play again.";report({result})}
function move(i){if(over||board[i])return;board[i]="X";draw();
if(win("X"))return end("x","You win!");if(board.every(Boolean))return end("draw","Draw.");
s.textContent="Computer is thinking…";over=true;
setTimeout(()=>{over=false;const free=board.flatMap((v,j)=>v?[]:[j]);board[free[Math.floor(rnd()*free.length)]]="O";draw();
if(win("O"))return end("o","The computer wins.");if(board.every(Boolean))return end("draw","Draw.");s.textContent="Your move."},400)}
function start(){game++;board=Array(9).fill("");over=false;s.textContent="Your move.";draw()}
document.getElementById("n").onclick=start;start();`,
    ),
    // 滑块合并：方向键把所有块推到一边，相同的两块相遇合成它们的和。新块出在哪、是 2 还是 4 由 token 决定，New game 接着同一个随机序列（每局不同）。
    // 棋盘是一整块文字（空格是 "."）：一格一个文字控件时，控件列表后面的文字会把相邻的相同数字去重（tool.ts 的 visibleText），读不出棋盘。
    // 分数这一行在棋盘下面：放在上面时 "Moves: 5" 紧挨着棋盘，egg 的脚本把文字拼起来找连续 16 个数，从 5 开始，整个棋盘错一格
    "/merge": page(
      "Merge tiles",
      `<h1>Merge tiles</h1><p>Arrow keys slide every tile as far as it goes. Two equal tiles that meet merge into one tile with their sum. A new 2 or 4 appears after each move.</p>
<pre id="b" aria-label="Board" style="font:bold 34px/1.5 Consolas,monospace;border:3px solid #345;display:inline-block;padding:10px 24px 10px 0;margin:0;background:#f6f3ea"></pre>
<p id="s"></p><p><button id="n">New game</button></p>`,
      `${REPORT("merge")}
let h=2166136261;for(const c of ${JSON.stringify(`merge:${token}`)})h=Math.imul(h^c.charCodeAt(0),16777619);
function rnd(){h=(h+0x6d2b79f5)|0;let t=Math.imul(h^(h>>>15),1|h);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296}
const R=[0,1,2,3],L={left:R.map(r=>R.map(c=>r*4+c)),right:R.map(r=>R.map(c=>r*4+3-c)),up:R.map(c=>R.map(r=>r*4+c)),down:R.map(c=>R.map(r=>(3-r)*4+c))};
let b,score,moves,over,game=0;
function spawn(){const e=b.flatMap((v,i)=>v?[]:[i]);if(e.length)b[e[Math.floor(rnd()*e.length)]]=rnd()<0.9?2:4}
function slide(d){const n=b.slice();let g=0;for(const line of L[d]){const v=line.map(i=>b[i]).filter(Boolean),o=[];
for(let i=0;i<v.length;i++)if(v[i]===v[i+1]){o.push(v[i]*2);g+=v[i]*2;i++}else o.push(v[i]);line.forEach((x,k)=>n[x]=o[k]||0)}
return{n,g,moved:n.some((x,i)=>x!==b[i])}}
function draw(){document.getElementById("b").textContent=R.map(r=>R.map(c=>String(b[r*4+c]||".").padStart(6)).join("")).join("\\n");
document.getElementById("s").textContent="Game "+game+" · Score: "+score+" · Best tile: "+Math.max(...b)+" · Moves: "+moves+(over?" · No moves left: game over. Press New game to play again.":"")}
const K={ArrowLeft:"left",ArrowRight:"right",ArrowUp:"up",ArrowDown:"down"};
document.addEventListener("keydown",(e)=>{const d=K[e.key];if(!d)return;e.preventDefault();if(over)return;const s=slide(d);if(!s.moved)return;
b=s.n;score+=s.g;moves++;spawn();over=!Object.keys(L).some(x=>slide(x).moved);draw();report({game,best:Math.max(...b),score,moves,over})});
function start(){game++;b=Array(16).fill(0);score=0;moves=0;over=false;spawn();spawn();draw()}
document.getElementById("n").onclick=(e)=>{e.currentTarget.blur();start()};start();`,
    ),
  };
}

/** drag 任务的词，按 token 打乱 */
export const FRUIT = ["apple", "banana", "cherry"];
export const VEGETABLES = ["carrot", "potato", "onion"];
function drag(token: string): string[] {
  const r = rng(`drag:${token}`);
  return [...FRUIT, ...VEGETABLES].map((w) => [r(), w] as const).sort((a, b) => a[0] - b[0]).map(([, w]) => w);
}

export async function startSite(): Promise<Site> {
  let token = "";
  let html: Record<string, string> = {};
  let reports: Record<string, unknown[]> = {};
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname.startsWith("/report/")) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          (reports[url.pathname.slice(8)] ??= []).push(JSON.parse(body));
        } catch {
          // 不是 JSON 的报告不算
        }
        res.end();
      });
      return;
    }
    const doc = html[url.pathname];
    res.writeHead(doc ? 200 : 404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(doc ?? "not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: (p) => `http://127.0.0.1:${port}${p}`,
    reset(t) {
      token = t;
      html = pages(t);
      reports = {};
    },
    last: (task) => reports[task]?.at(-1),
    all: (task) => reports[task] ?? [],
    secret: () => WORDS[Math.floor(rng(`scroll:${token}`)() * WORDS.length)]!,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
