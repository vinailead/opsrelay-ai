const PRESETS = {
  checkout:
    "Production checkout service is seeing intermittent 502 errors on express@4.17.1. Check Cloudflare and GitHub vendor status, audit express@4.17.1 for CVEs, and check open issues in expressjs/express.",
  python:
    "Security review alert: our billing worker uses requests==2.25.0. Check OSV vulnerabilities, latest PyPI release, and open issues in psf/requests.",
  vendors:
    "Run a full upstream cloud health check across GitHub, Cloudflare, Vercel, and npm before our release deployment.",
};

let selectedWorkflowId = null;
let workflowsCache = [];
let sessionId = `web_${Math.random().toString(36).slice(2, 10)}`;

const el = (id) => document.getElementById(id);

function announce(msg) {
  const box = el("announcer");
  if (!box) return;
  box.textContent = "";
  requestAnimationFrame(() => {
    box.textContent = msg;
  });
}

function statusPillClass(status) {
  if (status === "completed" || status === "ok" || status === "closed") return "pill pill-ok";
  if (status === "failed" || status === "critical" || status === "error" || status === "open") {
    return "pill pill-danger";
  }
  if (status === "retrying" || status === "warning" || status === "half_open") {
    return "pill pill-warn";
  }
  return "pill pill-info";
}

function formatTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return iso;
  }
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function loadHealth() {
  try {
    const data = await fetchJson("/api/v1/health");
    const modePill = el("mode-pill");
    if (data.claude.mode === "claude-live") {
      modePill.textContent = `Live Claude: ${data.claude.model}`;
      modePill.className = "pill pill-ok";
    } else {
      modePill.textContent = "Simulated Orchestrator (Live APIs)";
      modePill.className = "pill pill-warn";
    }

    el("stat-total").textContent = String(data.stats.total);
    el("stat-completed").textContent = String(data.stats.completed);
    el("stat-active").textContent = String(data.stats.queuedOrRunning);
    el("stat-duration").textContent = `${data.stats.avgDurationMs} ms`;

    renderIntegrations(data.integrations || []);
  } catch (err) {
    console.error("Health check failed:", err);
  }
}

function renderIntegrations(items) {
  const list = el("integration-list");
  list.replaceChildren();

  for (const item of items) {
    const li = document.createElement("li");
    li.className = "integration-item";

    const head = document.createElement("div");
    head.className = "integration-head";

    const name = document.createElement("strong");
    name.textContent = item.provider;

    const state = document.createElement("span");
    state.className = statusPillClass(item.state);
    state.textContent = `circuit: ${item.state}`;

    head.append(name, state);

    const meta = document.createElement("div");
    meta.className = "muted";
    meta.textContent = `${item.totalRequests} req • ${item.cacheHits} cache hits • ${item.avgLatencyMs}ms avg • ${item.totalFailures} fail`;

    li.append(head, meta);

    if (item.state !== "closed") {
      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "btn btn-secondary";
      resetBtn.textContent = `Reset ${item.provider} circuit`;
      resetBtn.addEventListener("click", async () => {
        await fetchJson(`/api/v1/integrations/${encodeURIComponent(item.provider)}/reset-circuit`, {
          method: "POST",
        });
        announce(`Circuit breaker reset for ${item.provider}`);
        await loadHealth();
      });
      li.append(resetBtn);
    }

    list.append(li);
  }
}

async function loadWorkflows() {
  const data = await fetchJson("/api/v1/workflows?limit=25");
  workflowsCache = data.workflows || [];
  renderWorkflowList();

  if (!selectedWorkflowId && workflowsCache.length > 0) {
    await selectWorkflow(workflowsCache[0].id);
  }
}

function renderWorkflowList() {
  const list = el("workflow-list");
  list.replaceChildren();

  if (workflowsCache.length === 0) {
    const li = document.createElement("li");
    li.className = "empty-state";
    li.textContent = "No workflows yet. Submit a triage request to start.";
    list.append(li);
    return;
  }

  for (const wf of workflowsCache) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "workflow-btn";
    if (wf.id === selectedWorkflowId) {
      btn.setAttribute("aria-current", "true");
    }

    const top = document.createElement("div");
    top.className = "wf-top";

    const idSpan = document.createElement("span");
    idSpan.className = "muted";
    idSpan.textContent = `${wf.id} • ${wf.channel}`;

    const badge = document.createElement("span");
    badge.className = statusPillClass(wf.status);
    badge.textContent = wf.result?.severity ? `${wf.status} · ${wf.result.severity}` : wf.status;

    top.append(idSpan, badge);

    const msg = document.createElement("span");
    msg.className = "wf-msg";
    msg.textContent = wf.message;

    const foot = document.createElement("span");
    foot.className = "muted";
    foot.textContent = `${formatTime(wf.createdAt)}${wf.durationMs ? ` • ${wf.durationMs}ms` : ""}`;

    btn.append(top, msg, foot);
    btn.addEventListener("click", () => selectWorkflow(wf.id));
    li.append(btn);
    list.append(li);
  }
}

async function selectWorkflow(id) {
  selectedWorkflowId = id;
  renderWorkflowList();
  try {
    const data = await fetchJson(`/api/v1/workflows/${encodeURIComponent(id)}`);
    renderWorkflowDetail(data.workflow, data.steps || []);
  } catch (err) {
    console.error("Failed loading workflow detail:", err);
  }
}

function renderWorkflowDetail(wf, steps) {
  el("report-empty").hidden = true;
  el("report-content").hidden = false;

  const retryBtn = el("retry-workflow-btn");
  const copyBtn = el("copy-reply-btn");

  retryBtn.hidden = wf.status === "queued" || wf.status === "running";
  copyBtn.hidden = !wf.result?.replyText;

  const sevEl = el("report-severity");
  if (wf.result) {
    sevEl.textContent = wf.result.severity;
    sevEl.dataset.severity = wf.result.severity;
    el("report-headline").textContent = wf.result.headline;
    el("report-meta").textContent =
      `Workflow ${wf.id} • ${wf.channel} • ${wf.result.orchestratorMode} (${wf.result.model})` +
      (wf.durationMs ? ` • ${wf.durationMs}ms` : "") +
      (wf.result.usage?.inputTokens
        ? ` • ${wf.result.usage.inputTokens + wf.result.usage.outputTokens} tokens`
        : "");
    el("report-summary").textContent = wf.result.summary;
    el("report-root-cause").textContent = wf.result.rootCauseHypothesis;

    const actionsEl = el("report-actions");
    actionsEl.replaceChildren();
    for (const act of wf.result.recommendedActions || []) {
      const li = document.createElement("li");
      li.textContent = act;
      actionsEl.append(li);
    }

    const evEl = el("report-evidence");
    evEl.replaceChildren();
    for (const ev of wf.result.evidence || []) {
      const li = document.createElement("li");
      li.className = "evidence-item";
      const left = document.createElement("div");
      const src = document.createElement("strong");
      src.textContent = `${ev.source}: `;
      const desc = document.createElement("span");
      desc.textContent = ev.finding;
      left.append(src, desc);

      const pill = document.createElement("span");
      pill.className = statusPillClass(ev.status);
      pill.textContent = ev.status;

      li.append(left, pill);
      evEl.append(li);
    }

    el("report-reply").textContent = wf.result.replyText;
  } else {
    sevEl.textContent = wf.status.toUpperCase();
    sevEl.dataset.severity = wf.status === "failed" ? "P1" : "INFO";
    el("report-headline").textContent =
      wf.status === "failed" ? "Workflow Failed" : "Executing Multi-API Triage Workflow…";
    el("report-meta").textContent = `Workflow ${wf.id} • ${wf.channel} • attempt ${wf.attempts}`;
    el("report-summary").textContent = wf.error || "Orchestrating external API calls and synthesizing findings…";
    el("report-root-cause").textContent = "Pending completion.";
    el("report-actions").replaceChildren();
    el("report-evidence").replaceChildren();
    el("report-reply").textContent = wf.error || "Running…";
  }

  const tbody = el("steps-tbody");
  tbody.replaceChildren();
  for (const step of steps) {
    const tr = document.createElement("tr");

    const tdName = document.createElement("td");
    tdName.textContent = step.name;

    const tdType = document.createElement("td");
    tdType.textContent = step.stepType;

    const tdStatus = document.createElement("td");
    const st = document.createElement("span");
    st.className = statusPillClass(step.status);
    st.textContent = step.status;
    tdStatus.append(st);

    const tdLat = document.createElement("td");
    tdLat.textContent = step.latencyMs !== null ? `${step.latencyMs}ms` : "—";

    const tdDetails = document.createElement("td");
    const snippet = step.inputJson || step.outputJson || "—";
    tdDetails.textContent = snippet.length > 140 ? `${snippet.slice(0, 140)}…` : snippet;

    tr.append(tdName, tdType, tdStatus, tdLat, tdDetails);
    tbody.append(tr);
  }
}

function connectEventStream() {
  const source = new EventSource("/api/v1/events");
  const badge = el("sse-badge");

  source.addEventListener("open", () => {
    badge.textContent = "Live Stream";
    badge.className = "pill pill-ok";
  });

  source.addEventListener("error", () => {
    badge.textContent = "Reconnecting…";
    badge.className = "pill pill-warn";
  });

  source.addEventListener("workflow_updated", async (event) => {
    const payload = JSON.parse(event.data);
    const wf = payload.workflow;
    const idx = workflowsCache.findIndex((item) => item.id === wf.id);
    if (idx >= 0) workflowsCache[idx] = wf;
    else workflowsCache.unshift(wf);

    renderWorkflowList();
    if (selectedWorkflowId === wf.id) {
      await selectWorkflow(wf.id);
    }
    if (wf.status === "completed" || wf.status === "failed") {
      announce(`Workflow ${wf.id} ${wf.status}`);
      await loadHealth();
    }
  });

  source.addEventListener("step_added", async (event) => {
    const payload = JSON.parse(event.data);
    if (selectedWorkflowId === payload.workflowId) {
      await selectWorkflow(payload.workflowId);
    }
  });
}

function wireUiEvents() {
  document.querySelectorAll(".chip[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.preset;
      el("triage-message").value = PRESETS[key] || "";
      el("triage-message").focus();
    });
  });

  el("triage-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const message = el("triage-message").value.trim();
    if (!message) return;

    const submitBtn = el("submit-triage-btn");
    submitBtn.disabled = true;
    try {
      const idempotencyKey = el("triage-idem").value.trim() || undefined;
      const channel = el("triage-channel").value;
      const data = await fetchJson("/api/v1/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message,
          channel,
          sessionId,
          sender: "console-operator",
          idempotencyKey,
        }),
      });

      selectedWorkflowId = data.workflow.id;
      announce(
        data.deduplicated
          ? `Deduplicated existing workflow ${data.workflow.id}`
          : `Queued triage workflow ${data.workflow.id}`
      );
      await loadWorkflows();
      await selectWorkflow(data.workflow.id);
      await loadHealth();
    } catch (err) {
      announce(`Error: ${err.message}`);
    } finally {
      submitBtn.disabled = false;
    }
  });

  el("retry-workflow-btn").addEventListener("click", async () => {
    if (!selectedWorkflowId) return;
    await fetchJson(`/api/v1/workflows/${encodeURIComponent(selectedWorkflowId)}/retry`, {
      method: "POST",
    });
    announce(`Re-queued workflow ${selectedWorkflowId}`);
    await loadHealth();
  });

  el("copy-reply-btn").addEventListener("click", async () => {
    const text = el("report-reply").textContent || "";
    if (!text) return;
    await navigator.clipboard.writeText(text);
    announce("Bot reply copied to clipboard");
  });

  el("refresh-btn").addEventListener("click", async () => {
    await Promise.all([loadHealth(), loadWorkflows()]);
    announce("Dashboard refreshed");
  });

  // Native <dialog> wiring
  const claudeDialog = el("claude-dialog");
  const webhookDialog = el("webhook-dialog");

  el("open-claude-btn").addEventListener("click", () => claudeDialog.showModal());
  el("open-webhook-btn").addEventListener("click", () => webhookDialog.showModal());

  document.querySelectorAll(".close-modal-btn").forEach((btn) => {
    btn.addEventListener("click", () => btn.closest("dialog")?.close());
  });

  el("claude-config-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const apiKey = el("claude-key-input").value.trim();
    const model = el("claude-model-input").value.trim();
    await fetchJson("/api/v1/config/claude", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey, model }),
    });
    claudeDialog.close();
    announce("Claude configuration updated");
    await loadHealth();
  });

  el("clear-claude-key-btn").addEventListener("click", async () => {
    el("claude-key-input").value = "";
    await fetchJson("/api/v1/config/claude", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "" }),
    });
    claudeDialog.close();
    announce("Switched to Simulated Orchestrator mode");
    await loadHealth();
  });

  el("webhook-sim-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const resultEl = el("wh-result");
    resultEl.textContent = "Signing & dispatching webhook…";
    try {
      const data = await fetchJson("/api/v1/webhooks/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: el("wh-channel").value,
          sender: el("wh-sender").value.trim(),
          eventId: el("wh-event-id").value.trim() || undefined,
          message: el("wh-message").value.trim(),
        }),
      });
      resultEl.textContent = `Verified HMAC (${data.signatureHeader.slice(0, 22)}…) → Workflow ${data.workflow.id}${data.deduplicated ? " (deduplicated)" : ""}`;
      selectedWorkflowId = data.workflow.id;
      await loadWorkflows();
      await selectWorkflow(data.workflow.id);
      await loadHealth();
    } catch (err) {
      resultEl.textContent = `Error: ${err.message}`;
    }
  });
}

async function init() {
  wireUiEvents();
  connectEventStream();
  await Promise.all([loadHealth(), loadWorkflows()]);
}

init();
