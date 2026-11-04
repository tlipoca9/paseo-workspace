for (const time of document.querySelectorAll("time[datetime]")) {
  const date = new Date(time.dateTime);
  if (!Number.isNaN(date.getTime())) {
    time.textContent = date.toLocaleString(undefined, time.hasAttribute("data-clock")
      ? { hour: "2-digit", minute: "2-digit" }
      : { dateStyle: "medium", timeStyle: "short" });
  }
}

for (const pre of document.querySelectorAll("pre")) {
  const code = pre.querySelector("code");
  if (!code) continue;
  const actions = document.createElement("div");
  actions.className = "code-actions";
  const language = document.createElement("span");
  const heading = pre.closest(".tool-body > section")?.querySelector(":scope > h2");
  language.textContent = [...code.classList].find((name) => name.startsWith("language-"))?.slice(9) || heading?.textContent || "text";
  heading?.classList.add("visually-hidden");
  actions.append(language);
  if (navigator.clipboard && window.isSecureContext) {
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "copy";
    copy.textContent = "复制";
    copy.setAttribute("aria-label", "复制代码或执行结果");
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(code.textContent || "");
        copy.textContent = "已复制";
      } catch {
        copy.textContent = "请选中文本复制";
      }
      setTimeout(() => { copy.textContent = "复制"; }, 2000);
    });
    actions.append(copy);
  }
  const block = document.createElement("div");
  block.className = "code-block";
  pre.before(block);
  block.append(actions, pre);
}

for (const image of document.querySelectorAll(".markdown img")) {
  image.loading = "lazy";
  image.decoding = "async";
  if (image.closest("a")) continue;
  const link = document.createElement("a");
  link.href = image.src;
  link.target = "_blank";
  link.rel = "noopener";
  link.title = "查看原图";
  image.before(link);
  link.append(image);
}

const tools = [...document.querySelectorAll("details.tool")];
const toggle = document.getElementById("toggle-tools");
if (toggle && tools.length) {
  toggle.hidden = false;
  const update = () => { toggle.textContent = tools.every((tool) => tool.open) ? "折叠执行结果" : "展开执行结果"; };
  toggle.addEventListener("click", () => {
    const open = !tools.every((tool) => tool.open);
    for (const tool of tools) tool.open = open;
    update();
  });
  for (const tool of tools) tool.addEventListener("toggle", update);
}
