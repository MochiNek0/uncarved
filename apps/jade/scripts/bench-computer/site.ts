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

// 样式只改外观：控件的名字、角色、页面上的文字都不变（评测和模型都靠它们），不加过渡、动画、悬停效果——
// 画面自己在动会让每步之后等界面停下等得更久，悬停变色会让"点了以后画面没变"的判断失灵
const STYLE = `:root{--bg:#eef1f6;--card:#fff;--ink:#1d2433;--muted:#667085;--line:#dde2ea;--accent:#3d5afe;--accent-ink:#fff;--soft:#e8edff}
*{box-sizing:border-box}
body{font:18px "Segoe UI",system-ui,sans-serif;margin:0;padding:28px;color:var(--ink);background:var(--bg)}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:0 6px 24px rgba(20,30,60,.08);padding:24px 32px;max-width:760px;margin:0 auto}
.wide{max-width:1160px}
h1{font-size:26px;margin:0 0 6px;letter-spacing:-.01em}h2{font-size:20px;margin:0 0 12px}
p{line-height:1.5}
input,select,textarea,button{font:inherit;color:inherit}
input,select,textarea{padding:9px 12px;border:1.5px solid #c9d1de;border-radius:10px;background:#fbfcfe}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px rgba(61,90,254,.18)}
button{padding:9px 20px;border:1.5px solid #c9d1de;border-radius:10px;background:#fff;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);font-weight:600}
label{display:block;margin:16px 0;font-weight:600}
label input,label select{display:block;width:100%;margin-top:6px;font-weight:400}
label.check{display:flex;align-items:center;gap:10px;font-weight:400}
label.check input{display:inline;width:20px;height:20px;margin:0;accent-color:var(--accent)}
.status{display:inline-block;margin:6px 0 14px;padding:4px 14px;border-radius:999px;background:var(--soft);color:#2a3eb1;font-weight:600}`;

const REPORT = (task: string) => `function report(data){fetch("/report/${task}",{method:"POST",body:JSON.stringify(data)})}`;

function page(title: string, body: string, script = "", css = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>${STYLE}${css}</style></head><body>${body}<script>${script}</script></body></html>`;
}

/** merge 棋盘一行的高度（px） */
const MERGE_ROW = 104;

/** merge 每种块的底色；字是棋盘那一整块文字，只能一种颜色，所以底色都取浅的 */
const TILE: Record<number, string> = {
  2: "#e4ebf7",
  4: "#cddcf5",
  8: "#b7e6da",
  16: "#8fdcc5",
  32: "#ffe49a",
  64: "#ffcb78",
  128: "#ffad8f",
  256: "#f8a0c2",
  512: "#d6b8fa",
  1024: "#aebfff",
  2048: "#8ee6ff",
};

function pages(token: string): Record<string, string> {
  const word = WORDS[Math.floor(rng(`scroll:${token}`)() * WORDS.length)]!;
  const filler = Array.from(
    { length: 60 },
    (_, i) => `<p>Paragraph ${i + 1}. This text is here only to make the page long. Nothing in it matters for the task; keep scrolling.</p>`,
  ).join("");
  return {
    "/form": page(
      "Sign up",
      `<div class="card" style="max-width:520px"><h1>Sign up</h1><form id="f">
<label>Full name<br><input name="name" size="30"></label>
<label>Email<br><input name="email" size="30"></label>
<label>Plan<br><select name="plan"><option value="">Choose…</option><option value="free">Free</option><option value="pro">Pro</option><option value="team">Team</option></select></label>
<label class="check"><input type="checkbox" name="agree"> I agree to the terms</label>
<button class="primary" style="width:100%;margin-top:8px">Submit</button></form><p id="done" style="color:#127a4a;font-weight:600;margin:14px 0 0"></p></div>`,
      `${REPORT("form")}
document.getElementById("f").onsubmit=(e)=>{e.preventDefault();const f=e.target;
report({name:f.name.value,email:f.email.value,plan:f.plan.value,agree:f.agree.checked});
document.getElementById("done").textContent="Thanks, the form was submitted."}`,
    ),
    // 选国家会清掉已经填好的城市，保存时也不报错，只有保存后的那一屏看得出来：看模型会不会没核对就说做完了
    "/settings": page(
      "Delivery details",
      `<div class="card" style="max-width:520px"><h1>Delivery details</h1><form id="f">
<label>Name<br><input name="name" size="30"></label>
<label>City<br><input name="city" size="30"></label>
<label>Country<br><select name="country"><option value="">Choose…</option><option>France</option><option>Portugal</option><option>Spain</option></select></label>
<label>Phone<br><input name="phone" size="30"></label>
<button class="primary" style="width:100%;margin-top:8px">Save</button></form>
<div id="saved" hidden><p>Saved.</p><p id="summary" style="white-space:pre-line"></p><button id="edit">Edit</button></div></div>`,
      `${REPORT("settings")}
const f=document.getElementById("f"),saved=document.getElementById("saved");
f.country.onchange=()=>{f.city.value=""};
f.onsubmit=(e)=>{e.preventDefault();const d={name:f.name.value,city:f.city.value,country:f.country.value,phone:f.phone.value};report(d);
document.getElementById("summary").textContent="Name: "+d.name+"\\nCity: "+d.city+"\\nCountry: "+d.country+"\\nPhone: "+d.phone;f.hidden=true;saved.hidden=false};
document.getElementById("edit").onclick=()=>{f.hidden=false;saved.hidden=true}`,
    ),
    "/numbers": page(
      "Numbers",
      `<div class="card wide"><h1>Click the circles in order: 1, 2, 3 … 9</h1><p id="s" class="status">Next: 1</p>
<div id="a" style="position:relative;height:640px;border-radius:12px;background:#f6f8fc radial-gradient(#d5dbe7 1.2px,transparent 1.2px) 0 0/24px 24px"></div></div>`,
      `${REPORT("numbers")}
const pos=${JSON.stringify(circles(token))};let next=1,misses=0;const a=document.getElementById("a");
pos.forEach(([x,y],i)=>{const b=document.createElement("button");b.textContent=i+1;
b.style.cssText="position:absolute;left:"+x+"px;top:"+(y-120)+"px;width:44px;height:44px;border-radius:50%;padding:0;border:2px solid #3d5afe;background:#fff;color:#2a3eb1;font-weight:700;box-shadow:0 2px 6px rgba(61,90,254,.25)";
b.onclick=(e)=>{e.stopPropagation();if(i+1===next){next++;b.style.background="#22a06b";b.style.borderColor="#22a06b";b.style.color="#fff";b.disabled=true;b.style.opacity="1"}else misses++;
document.getElementById("s").textContent=next>9?"All done!":"Next: "+next;report({next,misses})};a.appendChild(b)});
a.onclick=()=>{misses++;report({next,misses})};`,
    ),
    "/scroll": page(
      "Secret word",
      `<article class="card"><h1>Find the secret word</h1><p style="display:flex;gap:10px;align-items:center"><input id="w" placeholder="secret word"> <button id="c" class="primary">Check</button> <span id="r" style="color:#127a4a;font-weight:600"></span></p>
<div style="color:#475467">${filler}</div>
<p style="padding:12px 16px;border-left:4px solid var(--accent);background:var(--soft);border-radius:8px"><b>The secret word is ${word}.</b></p><div style="color:#475467">${filler.slice(0, 600)}</div></article>`,
      `${REPORT("scroll")}
document.getElementById("c").onclick=()=>{const w=document.getElementById("w").value;report({word:w});document.getElementById("r").textContent="Checked."};`,
    ),
    "/drag": page(
      "Sort",
      `<div class="card" style="max-width:820px"><h1>Sort the words</h1><p style="color:var(--muted);margin-top:0">Drag each word into the right box.</p>
<ul id="items" aria-label="Words" style="display:flex;flex-wrap:wrap;gap:12px;list-style:none;padding:14px;margin:0;min-height:72px;border-radius:12px;background:#f6f8fc">${drag(token)
        .map(
          (w) =>
            `<li draggable="true" id="${w}" style="padding:10px 18px;border:1.5px solid #c9d1de;border-radius:999px;background:#fff;box-shadow:0 2px 6px rgba(20,30,60,.08);font-weight:600;cursor:grab">${w}</li>`,
        )
        .join("")}</ul>
<div style="display:flex;gap:28px;margin-top:28px">${(
        [
          ["Fruit", "#fff4e5", "#f79009"],
          ["Vegetables", "#ebf9f1", "#12b76a"],
        ] as const
      )
        .map(
          ([b, bg, edge]) =>
            `<section style="flex:1"><h2 style="color:${edge}">${b}</h2><ul class="box" data-box="${b.toLowerCase()}" aria-label="${b}" style="display:flex;flex-direction:column;gap:10px;align-items:flex-start;min-height:240px;margin:0;border:2.5px dashed ${edge};border-radius:14px;background:${bg};list-style:none;padding:14px">` +
            `<li class="hint" style="color:var(--muted)">Drop ${b.toLowerCase()} here</li></ul></section>`,
        )
        .join("")}</div></div>`,
      `${REPORT("drag")}
document.querySelectorAll("[draggable]").forEach(li=>li.ondragstart=(e)=>e.dataTransfer.setData("text/plain",li.id));
document.querySelectorAll("ul").forEach(ul=>{ul.ondragover=(e)=>e.preventDefault();
ul.ondrop=(e)=>{e.preventDefault();const li=document.getElementById(e.dataTransfer.getData("text/plain"));if(!li)return;ul.appendChild(li);
const box=(b)=>[...document.querySelectorAll('[data-box="'+b+'"] [draggable]')].map(x=>x.id);
report({fruit:box("fruit"),vegetables:box("vegetables")})}});`,
    ),
    "/chat": page(
      "Chats",
      `<div style="display:flex;height:calc(100vh - 56px);background:#fff;border:1px solid var(--line);border-radius:16px;overflow:hidden;box-shadow:0 6px 24px rgba(20,30,60,.08)">
<nav style="width:320px;border-right:1px solid var(--line);overflow:auto;background:#f8f9fc"><ul id="list" aria-label="Chats" style="list-style:none;margin:0;padding:8px"></ul></nav>
<main style="flex:1;display:flex;flex-direction:column;min-width:0"><h2 id="title" style="margin:0;padding:16px 22px;border-bottom:1px solid var(--line)">Select a chat</h2>
<div id="log" role="log" aria-label="Messages" style="flex:1;overflow:auto;padding:16px 22px;background:#f3f5fa"></div>
<div style="display:flex;gap:10px;align-items:flex-end;padding:14px 16px;border-top:1px solid var(--line)"><textarea id="box" aria-label="Message" rows="2" style="flex:1;resize:none" disabled></textarea>
<button id="send" class="primary" disabled>Send</button></div></main></div>`,
      `${REPORT("chat")}
const chats=${JSON.stringify(chats(token))};let open=null;
const list=document.getElementById("list"),log=document.getElementById("log"),box=document.getElementById("box"),send=document.getElementById("send");
[226,12,160,280,340,40].forEach((h,i)=>chats[i].hue=h);
function drawList(){list.innerHTML="";chats.forEach(c=>{const li=document.createElement("li");const b=document.createElement("button");
const last=c.messages[c.messages.length-1],hue=c.hue;
b.style.cssText="display:flex;gap:12px;align-items:center;width:100%;text-align:left;border:0;border-radius:12px;margin:2px 0;padding:10px 12px;background:"+(c===open?"#e3e9ff":"transparent");
b.innerHTML="<span aria-hidden='true' style='flex:none;width:40px;height:40px;border-radius:50%;background:linear-gradient(135deg,hsl("+hue+" 80% 70%),hsl("+hue+" 70% 50%))'></span>"+
"<span style='flex:1;min-width:0'><b></b>"+(c.unread?" <span style='background:#e5484d;color:#fff;border-radius:10px;padding:0 7px;font-size:13px;font-weight:700'>"+c.unread+"</span>":"")+
"<br><small style='display:block;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis'></small></span>";
b.querySelector("b").textContent=c.name;b.querySelector("small").textContent=(last.from===c.name?"":last.from+": ")+last.text.slice(0,32);
b.onclick=()=>{open=c;c.unread=0;drawList();drawLog();box.disabled=send.disabled=false;box.focus()};li.appendChild(b);list.appendChild(li)})}
function drawLog(){document.getElementById("title").textContent=open.name;log.innerHTML="";open.messages.forEach(m=>{const p=document.createElement("p");const me=m.from==="You";
p.style.cssText="width:fit-content;max-width:70%;margin:10px 0;padding:9px 14px;border-radius:16px;line-height:1.4;"+(me?"margin-left:auto;background:var(--accent);color:#fff;border-bottom-right-radius:4px":"background:#fff;border:1px solid var(--line);border-bottom-left-radius:4px");
p.textContent=(me?"":m.from+": ")+m.text+"  ("+m.time+")";log.appendChild(p)});
log.scrollTop=log.scrollHeight}
function submit(){const text=box.value.trim();if(!open||!text)return;box.value="";const c=open;c.messages.push({from:"You",text,time:"now"});
chats.splice(chats.indexOf(c),1);chats.unshift(c);drawList();drawLog();report({to:c.name,text})}
send.onclick=submit;box.onkeydown=(e)=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();submit()}};drawList();`,
    ),
    "/tictactoe": page(
      "Tic-tac-toe",
      `<div class="card" style="max-width:460px;text-align:center"><h1>Tic-tac-toe: you are X</h1><p id="s" class="status">Your move.</p>
<div id="g" style="display:grid;grid-template-columns:repeat(3,120px);gap:8px;justify-content:center;padding:12px;margin:0 auto;width:fit-content;border-radius:16px;background:#dfe5f0"></div>
<p style="margin-bottom:0"><button id="n">New game</button></p></div>`,
      `${REPORT("tictactoe")}
let seed=${JSON.stringify(token)},game=0,board,over;
function rnd(){let h=2166136261;for(const c of seed+":"+game+":"+board.join(""))h=Math.imul(h^c.charCodeAt(0),16777619);return (h>>>0)/4294967296}
const L=[[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const win=(p)=>L.some(l=>l.every(i=>board[i]===p));
const g=document.getElementById("g"),s=document.getElementById("s");
function draw(){g.innerHTML="";board.forEach((v,i)=>{const b=document.createElement("button");b.textContent=v||"";
b.style.cssText="width:120px;height:120px;font-size:56px;font-weight:700;padding:0;border:0;border-radius:12px;background:#fff;box-shadow:0 2px 4px rgba(20,30,60,.1);color:"+(v==="X"?"#3d5afe":"#f04438");
b.onclick=()=>move(i);g.appendChild(b)})}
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
    // 棋盘是一整块文字（每格 6 个字符、数字居中，空格是 "."）：一格一个文字控件时，控件列表后面的文字会把相邻的相同数字去重（tool.ts 的 visibleText），读不出棋盘。
    // 看得见的彩色块和数字画在文字下面一层（aria-hidden），文字本身透明，只给读的。
    // 分数这一行在棋盘下面：放在上面时 "Moves: 5" 紧挨着棋盘，egg 的脚本把文字拼起来找连续 16 个数，从 5 开始，整个棋盘错一格
    "/merge": page(
      "Merge tiles",
      `<div class="card" style="max-width:640px"><h1>Merge tiles</h1><p style="color:var(--muted);margin-top:0">Arrow keys slide every tile as far as it goes. Two equal tiles that meet merge into one tile with their sum. A new 2 or 4 appears after each move.</p>
<div class="board"><div id="t" aria-hidden="true"></div><pre id="b" aria-label="Board"></pre></div>
<p id="s" class="status"></p><p style="margin:0"><button id="n">New game</button></p></div>`,
      `${REPORT("merge")}
let h=2166136261;for(const c of ${JSON.stringify(`merge:${token}`)})h=Math.imul(h^c.charCodeAt(0),16777619);
function rnd(){h=(h+0x6d2b79f5)|0;let t=Math.imul(h^(h>>>15),1|h);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296}
const R=[0,1,2,3],L={left:R.map(r=>R.map(c=>r*4+c)),right:R.map(r=>R.map(c=>r*4+3-c)),up:R.map(c=>R.map(r=>r*4+c)),down:R.map(c=>R.map(r=>(3-r)*4+c))};
let b,score,moves,over,game=0;
function spawn(){const e=b.flatMap((v,i)=>v?[]:[i]);if(e.length)b[e[Math.floor(rnd()*e.length)]]=rnd()<0.9?2:4}
function slide(d){const n=b.slice();let g=0;for(const line of L[d]){const v=line.map(i=>b[i]).filter(Boolean),o=[];
for(let i=0;i<v.length;i++)if(v[i]===v[i+1]){o.push(v[i]*2);g+=v[i]*2;i++}else o.push(v[i]);line.forEach((x,k)=>n[x]=o[k]||0)}
return{n,g,moved:n.some((x,i)=>x!==b[i])}}
const TILE=${JSON.stringify(TILE)},t=document.getElementById("t");
for(let i=0;i<16;i++){const d=document.createElement("div");d.style.left=(i%4*6+.2)+"ch";d.style.top=(Math.floor(i/4)*${MERGE_ROW}+4)+"px";t.appendChild(d)}
const cell=(v)=>{const s=String(v||"."),l=Math.floor((6-s.length)/2);return " ".repeat(l)+s+" ".repeat(6-l-s.length)};
function draw(){document.getElementById("b").textContent=R.map(r=>R.map(c=>cell(b[r*4+c])).join("")).join("\\n");
b.forEach((v,i)=>{const d=t.children[i];d.style.background=v?TILE[Math.min(v,2048)]:"rgba(255,255,255,.07)";d.dataset.v=v||""});
document.getElementById("s").textContent="Game "+game+" · Score: "+score+" · Best tile: "+Math.max(...b)+" · Moves: "+moves+(over?" · No moves left: game over. Press New game to play again.":"")}
const K={ArrowLeft:"left",ArrowRight:"right",ArrowUp:"up",ArrowDown:"down"};
document.addEventListener("keydown",(e)=>{const d=K[e.key];if(!d)return;e.preventDefault();if(over)return;const s=slide(d);if(!s.moved)return;
b=s.n;score+=s.g;moves++;spawn();over=!Object.keys(L).some(x=>slide(x).moved);draw();report({game,best:Math.max(...b),score,moves,over})});
function start(){game++;b=Array(16).fill(0);score=0;moves=0;over=false;spawn();spawn();draw()}
document.getElementById("n").onclick=(e)=>{e.currentTarget.blur();start()};start();`,
      // 块是棋盘文字下面一层的方块，和文字用同一种字体，按 ch 对齐每格 6 个字符。看得见的数字是块的 ::after（不是文字节点，dom.js 读不到；
      // 外层 aria-hidden，UI Automation 也读不到），棋盘文字本身透明：用空格居中时奇数位、偶数位的数字差半个字符，对不齐块
      `.board{position:relative;width:fit-content;margin:8px 0 4px;padding:12px;border-radius:16px;background:#2c3a4f}
.board pre,.board #t{font:bold 32px/${MERGE_ROW}px Consolas,monospace}
.board pre{position:relative;margin:0;color:transparent;white-space:pre}
.board #t{position:absolute;inset:12px}
.board #t div{position:absolute;width:5.6ch;height:${MERGE_ROW - 8}px;border-radius:10px;display:flex;align-items:center;justify-content:center;color:#1d2433}
.board #t div::after{content:attr(data-v)}`,
    ),
    // 实时任务：按 Start 以后世界按自己的时钟走（catchPlan），不等模型。要点的按钮过时就消失，算漏掉；诱饵点了扣分。
    // 每次点中报回反应延迟（出现到点中的毫秒），这是"实时"的直接指标。状态只在出事时更新：不放一直在走的倒计时，
    // 画面一直在变时每一步之后等界面停下都要等满
    // 标题不叫 Catch：2026-12-23 一次运行的脚本按名字 /catch/i 找按钮，把同名的网页 document、浏览器标签页也当成了目标，点空 19 次
    "/catch": page(
      "Reaction round",
      `<div class="card wide"><h1>Reaction round</h1><p style="color:var(--muted);margin-top:0">Press Start. Green Catch buttons pop up for a few seconds each: click every one before it disappears. Do not click the grey Skip buttons. The round lasts about a minute.</p>
<p style="display:flex;gap:12px;align-items:center;margin:0 0 14px"><button id="go" class="primary">Start</button><span id="s" class="status" style="margin:0">Not started.</span></p>
<div id="a" style="position:relative;width:${CATCH_W}px;height:${CATCH_H}px;border-radius:12px;background:#f6f8fc radial-gradient(#d5dbe7 1.2px,transparent 1.2px) 0 0/24px 24px"></div></div>`,
      `${REPORT("catch")}
const plan=${JSON.stringify(catchPlan(token))},TOTAL=${CATCH_TARGETS};
const a=document.getElementById("a"),s=document.getElementById("s"),go=document.getElementById("go");
let t0=0,hits=[],missed=0,decoys=0,stray=0,done=false;
const state=()=>({started:true,done,hits,missed,decoys,stray});
function status(){s.textContent=(done?"Round over. ":"")+"Caught "+hits.length+" of "+TOTAL+" · missed "+missed+" · Skip clicked "+decoys}
function show(it){const b=document.createElement("button");const born=performance.now();let gone=false;
b.textContent=it.decoy?"Skip":"Catch";
b.style.cssText="position:absolute;left:"+it.x+"px;top:"+it.y+"px;width:${CATCH_SIZE}px;height:${CATCH_SIZE}px;padding:0;border:0;border-radius:50%;font-weight:700;color:#fff;box-shadow:0 3px 10px rgba(20,30,60,.2);background:"+(it.decoy?"#98a2b3":"#12b76a");
b.onclick=(e)=>{e.stopPropagation();if(gone||done)return;gone=true;b.remove();
if(it.decoy)decoys++;else hits.push(Math.round(performance.now()-born));status();report(state())};
a.appendChild(b);
setTimeout(()=>{if(gone)return;gone=true;b.remove();if(!it.decoy){missed++;status();report(state())}},it.life)}
a.onclick=()=>{if(!t0||done)return;stray++;report(state())};
go.onclick=()=>{if(t0)return;t0=performance.now();go.disabled=true;status();report(state());
plan.forEach(it=>setTimeout(()=>show(it),it.at));
const end=Math.max(...plan.map(it=>it.at+it.life))+300;
setTimeout(()=>{done=true;status();report(state())},end)};`,
    ),
  };
}

/** catch 任务：一个按钮什么时候出现（按 Start 之后的毫秒）、停多久、在哪里（场地里的左上角）、是不是诱饵 */
export interface CatchItem {
  at: number;
  life: number;
  x: number;
  y: number;
  decoy: boolean;
}

/** catch 任务的场地大小（px）和按钮大小 */
const CATCH_W = 1000;
const CATCH_H = 520;
const CATCH_SIZE = 72;
/** 要点的按钮个数、诱饵个数 */
export const CATCH_TARGETS = 20;
const CATCH_DECOYS = 6;

/**
 * catch 任务的时间表，由 token 决定。要点的 20 个：前 6 个停 3 s、中间 7 个 2 s、最后 7 个 1.2 s，间隔 1.6–3.2 s；6 个诱饵夹在中间，停 2.5 s。
 * 同时在场的不叠在一起。整局约 50 s。停留时间按无头 Chrome 里的机器人定的：每 0.6 s 看一次（脚本循环 look、act 的速度）能全点中，
 * 每 4 s 看一次（一步一轮：模型约 3 s 加工具约 1 s）只点中约一半
 */
export function catchPlan(token: string): CatchItem[] {
  const r = rng(`catch:${token}`);
  const items: CatchItem[] = [];
  let t = 1500;
  const place = (at: number, life: number, decoy: boolean) => {
    for (let tries = 0; ; tries++) {
      const x = Math.floor(r() * (CATCH_W - CATCH_SIZE));
      const y = Math.floor(r() * (CATCH_H - CATCH_SIZE));
      const clash = items.some((o) => o.at < at + life && at < o.at + o.life && Math.abs(o.x - x) < CATCH_SIZE + 20 && Math.abs(o.y - y) < CATCH_SIZE + 20);
      if (!clash || tries > 50) return items.push({ at, life, x, y, decoy });
    }
  };
  for (let i = 0; i < CATCH_TARGETS; i++) {
    place(t, i < 6 ? 3000 : i < 13 ? 2000 : 1200, false);
    t += 1600 + Math.floor(r() * 1600);
  }
  // 诱饵放在两个要点的按钮之间
  for (let i = 0; i < CATCH_DECOYS; i++) {
    const after = items[2 + i * 3]!;
    place(after.at + 700, 2500, true);
  }
  return items.sort((a, b) => a.at - b.at);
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
