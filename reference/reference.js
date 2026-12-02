const byId = id => document.getElementById(id);
const view = byId("detail");
const list = byId("results");
const hints = ["Sandbox.Rigidbody", "Sandbox.PhysicsWorld", "Sandbox.ModelRenderer", "Editor.SceneEditorSession"];
let catalog = { builds: [] };
let revision = 0;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function page(changes = {}) {
  const params = new URLSearchParams(location.search);
  for (const [key, value] of Object.entries(changes)) value ? params.set(key, value) : params.delete(key);
  return params.size ? `/?${params}` : "/";
}

function link(label, changes) {
  const anchor = node("a", label);
  anchor.href = page(changes);
  return anchor;
}

function action(label, handler) {
  const button = node("button", label);
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
}

function notice(message) {
  const output = byId("notice");
  output.textContent = message;
  output.hidden = !message;
}

async function request(route, values = {}) {
  const params = new URLSearchParams(Object.entries(values).filter(([, value]) => value !== undefined && value !== ""));
  const response = await fetch(`/api/${route}?${params}`);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? "The reference request failed");
  return payload;
}

function buildName(entry) {
  if (!entry) return "Unknown build";
  return [entry.version ?? entry.id.slice(0, 12), entry.branch, entry.steamBuildId && `Steam ${entry.steamBuildId}`].filter(Boolean).join(" · ");
}

function fillBuilds(id, selected) {
  const select = byId(id);
  select.replaceChildren(...catalog.builds.map(build => {
    const option = node("option", buildName(build));
    option.value = build.id;
    return option;
  }));
  select.disabled = !catalog.builds.length;
  if (selected) select.value = selected;
}

function syncControls(params) {
  const compare = params.get("view") === "compare";
  const build = params.get("build") ?? catalog.current ?? catalog.builds[0]?.id;
  const from = params.get("from") ?? catalog.builds.find(entry => entry.id !== build)?.id;
  const to = params.get("to") ?? build;
  byId("compare-controls").hidden = !compare;
  fillBuilds("build", build);
  fillBuilds("from", from);
  fillBuilds("to", to);
  byId("query").value = params.get("q") ?? "";
  byId("kind").value = params.get("kind") ?? "type";
  for (const [id, mode] of [["browse-tab", "browse"], ["compare-tab", "compare"]]) {
    const tab = byId(id);
    tab.href = mode === "compare" ? page({ view: mode, from, to }) : page({ view: null });
    if ((mode === "compare") === compare) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  return { compare, build, from, to };
}

function addResult(name, changes, summary) {
  const item = node("li");
  const anchor = link(name, changes);
  if (changes.type === new URLSearchParams(location.search).get("type")) anchor.setAttribute("aria-current", "true");
  if (summary) anchor.append(node("small", summary.slice(0, 95)));
  item.append(anchor);
  list.append(item);
}

async function showResults(params, build, ticket) {
  const query = params.get("q");
  const title = byId("result-title");
  list.replaceChildren();
  if (!query) {
    title.textContent = "Common lookups";
    for (const name of hints) addResult(name, { type: name, member: null, assembly: null, offset: null });
    return;
  }
  title.textContent = "Search results";
  try {
    const { types, members } = await request("search", { q: query, build, kind: params.get("kind") ?? "type" });
    if (ticket !== revision) return;
    for (const type of types) addResult(type.FullName, { type: type.FullName, assembly: type.Assembly, member: null, offset: null }, type.Summary);
    for (const member of members) addResult(member.id, { type: member.typeName, assembly: null, member: member.id.slice(member.typeName.length + 1), offset: null }, member.kind);
    if (!list.childElementCount) list.append(node("li", "No matching symbols.", "empty"));
  } catch (error) {
    if (ticket === revision) list.append(node("li", error.message, "error"));
  }
}

function declaration(member) {
  const type = member.fieldType ?? member.returnType ?? member.FieldType ?? member.ReturnType;
  const parts = [member.visibility ?? member.Accessibility, (member.static ?? member.IsStatic) && "static", type, member.name ?? member.Name].filter(Boolean);
  const parameters = member.parameters ?? member.Parameters;
  const id = member.id ?? member.DocId ?? "";
  let text = parts.join(" ");
  if (id.startsWith("M:") && parameters) {
    text += `(${parameters.map(parameter => {
      const mode = parameter.Out ? "out" : parameter.In ? "in" : parameter.Ref ? "ref" : "";
      const name = [mode, mode ? parameter.Type.replace(/&$/, "") : parameter.Type, parameter.Name].filter(Boolean).join(" ");
      return parameter.Default === undefined ? name : `${name} = ${parameter.Default}`;
    }).join(", ")})`;
  }
  if (id.startsWith("P:") && member.accessors) {
    const visibility = member.visibility ?? member.Accessibility;
    text += ` { ${Object.entries(member.accessors).map(([name, accessor]) => `${accessor.visibility !== visibility ? `${accessor.visibility} ` : ""}${name};`).join(" ")} }`;
  }
  return text;
}

function metadata(record) {
  const layout = node("dl", undefined, "meta");
  const facts = [["Assembly", record.assembly], ["Visibility", record.availability?.visibility],
    ["Runtime", record.availability?.runtime], ["Gameplay sandbox", record.availability?.sandbox],
    ["Base type", record.type?.baseType], ["Interfaces", record.type?.interfaces?.join(", ")]];
  for (const [key, value] of facts) {
    if (!value) continue;
    const group = node("div");
    group.append(node("dt", key), node("dd", value));
    layout.append(group);
  }
  return layout;
}

function browse(record, args, offset) {
  view.append(node("h1", record.type.name), node("p", record.provenance, "provenance"));
  const typeLine = [record.type.visibility, record.type.static ? "static" : record.type.abstract ? "abstract" : record.type.sealed ? "sealed" : "",
    record.type.kind, record.type.name].filter(Boolean).join(" ");
  view.append(node("pre", typeLine, "signature"));
  if (record.documentation?.Summary) view.append(node("p", record.documentation.Summary));
  view.append(metadata(record));
  if (record.availability?.evidence) view.append(node("p", record.availability.evidence, "empty"));
  const actions = node("div", undefined, "actions");
  actions.append(action("Copy link", async () => {
    try { await navigator.clipboard.writeText(location.href); notice("Link copied."); }
    catch { notice("Copy the link from the address bar."); }
  }));
  if (args.member) actions.append(link("Back to type", { member: null, offset: null }));
  const source = node("pre", undefined, "source");
  source.hidden = true;
  actions.append(action("Find managed source", async () => {
    source.hidden = false;
    source.textContent = "Looking up the pinned source…";
    try { source.textContent = (await request("source", args)).text; }
    catch (error) { source.textContent = error.message; }
  }));
  view.append(actions, source);
  const total = args.member ? record.matchedMembers : record.totalMembers;
  view.append(node("h2", args.member ? `Overloads (${total ?? 0})` : `Members (${total ?? 0})`));
  const results = node("ul", undefined, "symbol-list");
  for (const entry of record.members ?? []) {
    const item = node("li");
    if (args.member) {
      const signature = node("pre", declaration(entry), "signature");
      item.append(signature, link(entry.id, { member: entry.id, offset: null }));
      if (entry.availability?.sandbox) item.append(node("p", entry.availability.sandbox, "empty"));
      if (entry.Documentation?.Summary) item.append(node("p", entry.Documentation.Summary));
    } else {
      const anchor = link(undefined, { member: entry.id, offset: null });
      anchor.append(node("code", declaration(entry)));
      item.append(anchor);
    }
    if (entry.obsolete) item.append(node("p", "Obsolete", "error"));
    results.append(item);
  }
  if (!results.childElementCount) results.append(node("li", "No matching members.", "empty"));
  view.append(results);
  const pages = node("div", undefined, "actions");
  if (offset > 0) pages.append(link("Previous members", { offset: Math.max(0, offset - 40) }));
  if (offset + 40 < total) pages.append(link("More members", { offset: offset + 40 }));
  view.append(pages);
}

function compareCards(before, after, diff, args) {
  view.append(node("h1", args.name));
  const download = node("a", "Download diff report");
  download.href = `/api/diff?${new URLSearchParams({ from: diff.from.id, to: diff.to.id, name: args.name, format: "markdown" })}`;
  download.download = "sbox-api-diff.md";
  const actions = node("div", undefined, "actions");
  actions.append(download);
  view.append(actions);
  const panels = node("div", undefined, "compare-panel");
  for (const [record, label, build] of [[before, "Base", diff.from], [after, "Compare", diff.to]]) {
    const panel = node("article");
    panel.append(node("h3", `${label} · ${buildName(build)}`), node("p", record.provenance, "provenance"));
    if (record.message) panel.append(node("p", record.message, "empty"));
    else {
      panel.append(metadata(record));
      const type = record.type;
      if (!args.member) panel.append(node("pre", [type.visibility, type.static ? "static" : type.abstract ? "abstract" : type.sealed ? "sealed" : "",
        type.kind, type.name].filter(Boolean).join(" "), "signature"));
      if (args.member) for (const member of record.members ?? []) panel.append(node("pre", declaration(member), "signature"));
      const delta = label === "Base" ? diff.removed : diff.added;
      panel.append(node("h3", label === "Base" ? `Removed (${delta.total})` : `Added (${delta.total})`));
      const changes = node("ul");
      for (const id of delta.ids) changes.append(node("li", id));
      panel.append(changes);
    }
    panels.append(panel);
  }
  view.append(panels, node("h2", `Changed declarations (${diff.changed.total})`));
  const changes = node("ul", undefined, "symbol-list");
  for (const { id, fields } of diff.changed.details) {
    const item = node("li");
    item.append(node("code", id), node("p", fields.join(", "), "empty"));
    changes.append(item);
  }
  if (!changes.childElementCount) changes.append(node("li", "No signature changes for this type.", "empty"));
  view.append(changes);
}

async function render() {
  const ticket = ++revision;
  const params = new URLSearchParams(location.search);
  const { compare, build, from, to } = syncControls(params);
  const args = { name: params.get("type") ?? undefined, member: params.get("member") ?? undefined, assembly: params.get("assembly") ?? undefined, build };
  notice("");
  void showResults(params, build, ticket);
  view.replaceChildren();
  if (!catalog.builds.length) {
    view.append(node("h1", "No indexed builds"), node("p", catalog.lastError ?? "Configure a local s&box installation and reload to read its API.", "empty"));
    return;
  }
  if (!args.name || (compare && (!from || !to || from === to))) {
    view.append(node("h1", compare ? "Compare builds" : "Installed API"), node("p", compare ?
      "Select two different retained builds and a symbol from the sidebar." : "Search for a type or select a common lookup from the sidebar.", "empty"));
    return;
  }
  view.append(node("p", "Loading symbol…", "empty"));
  try {
    if (compare) {
      const [before, after, diff] = await Promise.all([request("type", { ...args, build: from }), request("type", { ...args, build: to }), request("diff", { name: args.name, from, to })]);
      if (ticket !== revision) return;
      view.replaceChildren();
      compareCards(before, after, diff, args);
    } else {
      const offset = Number(params.get("offset") ?? 0);
      const record = await request("type", { ...args, offset });
      if (ticket !== revision) return;
      view.replaceChildren();
      if (record.message) view.append(node("h1", args.name), node("p", record.message, "empty"), node("p", record.provenance, "provenance"));
      else browse(record, args, offset);
    }
  } catch (error) {
    if (ticket === revision) view.replaceChildren(node("h1", "Unable to load symbol"), node("p", error.message, "error"));
  }
}

function go(changes, replace = false) {
  history[replace ? "replaceState" : "pushState"](null, "", page(changes));
  void render();
}

for (const field of ["build", "from", "to"]) byId(field).addEventListener("change", event => go({ [field]: event.target.value, offset: null }));
byId("search").addEventListener("submit", event => {
  event.preventDefault();
  go({ q: byId("query").value.trim(), kind: byId("kind").value });
});
byId("kind").addEventListener("change", () => go({ q: byId("query").value.trim(), kind: byId("kind").value }));
document.addEventListener("click", event => {
  if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const anchor = event.target.closest("a[href]");
  if (!anchor || anchor.origin !== location.origin || anchor.pathname !== "/") return;
  event.preventDefault();
  history.pushState(null, "", anchor.href);
  void render();
});
addEventListener("popstate", render);

try {
  catalog = await request("builds");
  const status = byId("index-status");
  status.dataset.current = String(catalog.state === "current");
  status.textContent = catalog.state === "current" ? "Installed index current" : `Installed index ${catalog.state}`;
  const params = new URLSearchParams(location.search);
  const build = params.get("build") ?? catalog.current ?? catalog.builds[0]?.id;
  const compare = params.get("view") === "compare";
  const defaults = { build, ...(compare ? { from: params.get("from") ?? catalog.builds.find(entry => entry.id !== build)?.id, to: params.get("to") ?? build } : {}) };
  if (Object.entries(defaults).some(([key, value]) => value && !params.has(key))) go(defaults, true);
  else await render();
} catch (error) {
  byId("index-status").textContent = "Index unavailable";
  view.replaceChildren(node("h1", "Unable to load the reference"), node("p", error.message, "error"));
}
