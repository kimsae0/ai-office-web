/*
 * AI 비서실 대시보드 (피클 AI × 메타 뮤즈)
 * - 빌드 단계 없음: GitHub Pages 에서 바로 동작
 * - 세션 토큰은 sessionStorage 에만 저장
 * - 탭1: 지시 보내기 + 25초 폴링으로 답변 확인(화면에 띄우면 즉시 ack)
 * - 탭2: 28초마다 피드 동기화, 3인 말풍선, 회의 중계문은 한 줄 배지로 접기
 * - 탭3: 안건 관리
 * - 탭4: 키링 업무 현황(관리자 세션 전용 GET /api/admin/tasks, 30초 폴링, 승인/거부)
 *        + 부이(vooy) 자동화 현황(GET /api/automation/results?limit=20, 옛 릴레이 404 면 숨김)
 */
(function () {
  "use strict";

  var CONFIG = window.AI_OFFICE_CONFIG || {};
  var KEYS = {
    token: "aio.token",
    email: "aio.email",
    target: "aio.target",
    mode: "aio.mode",
    turns: "aio.turns",
    clean: "aio.clean",
  };
  var POLL_DIRECT_MS = 25000;
  var POLL_ROOM_MS = 28000;
  var POLL_TASKS_MS = 30000;
  var TASK_STATUS_LABEL = {
    pending: "대기",
    claimed: "진행",
    waiting_approval: "승인대기",
    completed: "완료",
    dead_letter: "실패",
    rejected: "거부",
  };
  var TASK_KIND_LABEL = {
    price_check: "가격 확인",
    stock_check: "재고 확인",
    review_summary: "리뷰 요약",
    public_info_lookup: "공개 정보 조회",
  };
  var TASK_POLL_LABEL = { items: "대기 있음", empty: "대기 없음", error: "조회 실패" };
  var MEETING_RE = /^\[자동\s*회의\s*(\d+)\s*\/\s*(\d+)(?:\s*max)?\]\s*([\s\S]*)$/;

  var AGENTS = {
    pickle: { key: "pickle", name: "피클 AI", glyph: "ㅍ" },
    muse: { key: "muse", name: "메타 뮤즈", glyph: "뮤" },
    chatgpt: { key: "chatgpt", name: "ChatGPT", glyph: "G" },
  };

  var state = {
    token: null,
    email: null,
    target: "agent-room",
    mode: "single",
    turns: 4,
    clean: false,
    feed: [],
    replies: [],
    meetings: [],
    agendas: [],
    agendaFilter: "all",
    tasks: [],
    taskCounts: {},
    taskAlerts: [],
    taskPolls: [],
    taskFilter: "all",
    automation: { available: null, counts: {}, jobs: [], results: [], commandJobs: [], serverTime: "" },
    attachments: [],
    pendingSends: [],
    acked: {},
    pollTimer: null,
    pollKind: null,
    booted: false,
  };

  // ------------------------------------------------------------------ 유틸
  function $(id) {
    return document.getElementById(id);
  }

  function baseUrl() {
    return String(CONFIG.RELAY_API || "")
      .trim()
      .replace(/\/+$/, "");
  }

  function hasConfig() {
    return Boolean(String(CONFIG.GOOGLE_CLIENT_ID || "").trim()) && Boolean(baseUrl());
  }

  function sessionGet(key) {
    try {
      return sessionStorage.getItem(key);
    } catch (error) {
      return null;
    }
  }

  function sessionSet(key, value) {
    try {
      if (value === null || value === undefined || value === "") sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    } catch (error) {
      /* 사파리 프라이빗 모드 등: 저장이 안 돼도 동작에는 지장 없음 */
    }
  }

  function fmtTime(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    return date.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  }

  function agentFor(source) {
    if (source === "pickle") return AGENTS.pickle;
    if (source === "chatgpt") return AGENTS.chatgpt;
    return AGENTS.muse;
  }

  // 사용자가 회의 중에 끼워 넣은 발화(🙋 중간 의견).
  function isInterjection(item) {
    return item.kind === "interjection" || item.source === "user";
  }

  // 뮤즈 브리지가 올린 ChatGPT 발언(셋 다 회의 3라운드).
  function isChatGPT(item) {
    return item.source === "chatgpt" || item.kind === "chatgpt";
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function clear(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function detailMessage(payload, fallback) {
    if (!payload) return fallback;
    var detail = payload.detail;
    if (typeof detail === "string" && detail) return detail;
    if (Array.isArray(detail) && detail.length) {
      var first = detail[0];
      if (first && first.msg) return first.msg;
      return fallback;
    }
    return fallback;
  }

  // ------------------------------------------------------------------ API
  function ApiError(message, status, payload) {
    this.name = "ApiError";
    this.message = message;
    this.status = status;
    this.payload = payload;
  }
  ApiError.prototype = Object.create(Error.prototype);

  // 조건부 GET(ETag/304) 캐시 — GET 경로(쿼리 포함)별로 마지막에 받은 ETag. 메모리에만 둔다.
  //  - 다음 폴링에 If-None-Match 로 보내, 바뀐 것이 없으면 서버가 304(빈 본문)로 답하게 한다.
  //  - 쓰기 요청(send·reply·ack·interject·안건 변경 등)이나 로그아웃/401 뒤에는 비운다.
  var etagCache = {};

  function clearEtags() {
    etagCache = {};
  }

  async function api(path, options) {
    var opts = options || {};
    var method = String(opts.method || "GET").toUpperCase();
    var isGet = method === "GET";
    if (isGet && opts.force) delete etagCache[path];
    var headers = { Accept: "application/json" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.auth !== false && state.token) headers.Authorization = "Bearer " + state.token;
    if (isGet && etagCache[path]) headers["If-None-Match"] = etagCache[path];

    var response;
    try {
      response = await fetch(baseUrl() + path, {
        method: method,
        headers: headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        credentials: "omit",
        cache: "no-store",
      });
    } catch (error) {
      throw new ApiError("서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.", 0, null);
    }

    // 304 Not Modified — 바뀐 내용이 없다. 본문이 없으니 JSON 을 파싱하지 않고
    // 호출자에게 그대로 알린다(오류로 취급하지 않는다).
    if (isGet && response.status === 304) {
      return { notModified: true };
    }

    // 상태를 바꾸는 요청이 성공하면 모아 둔 ETag 를 비워, 다음 폴링이 200 으로
    // 새 내용을 받게 한다(화면이 액션 직후 바로 갱신된다).
    if (!isGet && response.ok) clearEtags();

    var data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }

    if (response.status === 401) {
      handleUnauthorized(detailMessage(data, "세션이 만료됐어요. 다시 로그인해 주세요."));
      throw new ApiError("로그인이 필요해요.", 401, data);
    }
    if (!response.ok) {
      throw new ApiError(
        detailMessage(data, "요청을 처리하지 못했어요. (" + response.status + ")"),
        response.status,
        data
      );
    }
    if (isGet) {
      var etag = response.headers.get("ETag");
      if (etag) etagCache[path] = etag;
      else delete etagCache[path];
    }
    return data || {};
  }

  // ------------------------------------------------------------------ 화면 전환
  function showLogin(message) {
    stopPolling();
    $("app-view").hidden = true;
    $("login-view").hidden = false;
    var error = $("login-error");
    if (message) {
      error.textContent = message;
      error.hidden = false;
    } else {
      error.hidden = true;
    }
    initGoogle();
  }

  function showApp() {
    $("login-view").hidden = true;
    $("app-view").hidden = false;
    $("user-email").textContent = state.email || "";
    if (window.matchMedia("(min-width: 1100px)").matches) {
      document.documentElement.setAttribute("data-wide", "");
    } else {
      document.documentElement.removeAttribute("data-wide");
    }
    applyComposerState();
    renderAttachments();
    switchTab(state.mode === "single" ? "direct" : "room");
  }

  function handleUnauthorized(message) {
    clearSession();
    showLogin(message || "세션이 만료됐어요. 다시 로그인해 주세요.");
  }

  function clearSession() {
    sessionSet(KEYS.token, null);
    sessionSet(KEYS.email, null);
    state.token = null;
    state.email = null;
    state.feed = [];
    state.pendingSends = [];
    state.acked = {};
    clearEtags();
  }

  function signOut() {
    clearSession();
    if (window.google && google.accounts && google.accounts.id) {
      try {
        google.accounts.id.disableAutoSelect();
      } catch (error) {
        /* GSI 미로드 환경 */
      }
    }
    showLogin(null);
  }

  // ------------------------------------------------------------------ 로그인
  var gsiStarted = false;

  function initGoogle() {
    var clientId = String(CONFIG.GOOGLE_CLIENT_ID || "").trim();
    var hint = $("setup-hint");

    if (!hasConfig()) {
      var missing = [];
      if (!clientId) missing.push("GOOGLE_CLIENT_ID");
      if (!baseUrl()) missing.push("RELAY_API");
      hint.textContent =
        "config.js 의 " + missing.join(" · ") + " 값이 아직 비어 있어요. 값을 채우면 Google 로그인 버튼이 나타납니다.";
      hint.hidden = false;
      return;
    }

    hint.hidden = true;
    if (gsiStarted) return;

    waitForGoogle(0).then(function (ready) {
      if (!ready) {
        hint.textContent = "Google 로그인 스크립트를 불러오지 못했어요. 새로고침해 주세요.";
        hint.hidden = false;
        return;
      }
      gsiStarted = true;
      google.accounts.id.initialize({
        client_id: clientId,
        callback: onCredential,
        auto_select: false,
        cancel_on_tap_outside: true,
        ux_mode: "popup",
      });
      var slot = $("gsi-button");
      clear(slot);
      google.accounts.id.renderButton(slot, {
        type: "standard",
        theme: "outline",
        size: "large",
        shape: "pill",
        text: "signin_with",
        logo_alignment: "left",
        locale: "ko",
        width: 300,
      });
    });
  }

  function waitForGoogle(attempt) {
    return new Promise(function (resolve) {
      if (window.google && google.accounts && google.accounts.id) return resolve(true);
      if (attempt > 80) return resolve(false);
      setTimeout(function () {
        waitForGoogle(attempt + 1).then(resolve);
      }, 100);
    });
  }

  async function onCredential(response) {
    var error = $("login-error");
    if (!response || !response.credential) {
      error.textContent = "Google 로그인 응답을 받지 못했어요. 다시 시도해 주세요.";
      error.hidden = false;
      return;
    }
    error.hidden = true;
    try {
      var data = await api("/api/auth/google", {
        method: "POST",
        auth: false,
        body: { credential: response.credential },
      });
      state.token = data.session_token;
      state.email = data.email;
      sessionSet(KEYS.token, state.token);
      sessionSet(KEYS.email, state.email);
      showApp();
    } catch (caught) {
      error.textContent = caught.message || "로그인에 실패했어요.";
      error.hidden = false;
      if (caught.status === 401) {
        try {
          google.accounts.id.disableAutoSelect();
        } catch (ignored) {
          /* noop */
        }
      }
    }
  }

  async function restoreSession() {
    var token = sessionGet(KEYS.token);
    var email = sessionGet(KEYS.email);
    if (!token) return false;
    state.token = token;
    state.email = email || null;
    try {
      var me = await api("/api/auth/me");
      state.email = me.email || state.email;
      sessionSet(KEYS.email, state.email);
      return true;
    } catch (error) {
      if (error.status === 401) return false;
      // 네트워크 오류면 세션을 지우지 않고 로그인 화면만 보여 준다.
      return false;
    }
  }

  // ------------------------------------------------------------------ 탭
  function switchTab(name) {
    var panels = { direct: "tab-direct", room: "tab-room", agenda: "tab-agenda", tasks: "tab-tasks" };
    Object.keys(panels).forEach(function (key) {
      var panel = $(panels[key]);
      var button = $("tab-btn-" + key);
      var active = key === name;
      if (panel) panel.hidden = !active;
      if (button) {
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-selected", active ? "true" : "false");
      }
    });

    if (name === "direct") {
      startPolling("direct");
      refreshReplies();
    } else if (name === "tasks") {
      startPolling("tasks");
      refreshTasks();
    } else {
      startPolling(name);
      refreshFeed();
    }
  }

  function startPolling(kind) {
    stopPolling();
    state.pollKind = kind;
    var interval =
      kind === "direct" ? POLL_DIRECT_MS : kind === "tasks" ? POLL_TASKS_MS : POLL_ROOM_MS;
    state.pollTimer = setInterval(function () {
      if (document.hidden) return;
      if (state.pollKind === "direct") refreshReplies();
      else if (state.pollKind === "tasks") refreshTasks();
      else refreshFeed();
    }, interval);
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
    state.pollKind = null;
  }

  document.addEventListener("visibilitychange", function () {
    if (document.hidden || !state.token) return;
    if (state.pollKind === "direct") refreshReplies();
    else if (state.pollKind === "tasks") refreshTasks();
    else if (state.pollKind) refreshFeed();
  });

  // ------------------------------------------------------------------ 입력 상태
  function applyComposerState() {
    var turnsBox = $("turn-pills");
    var hint = $("mode-hint");
    var input = $("message-input");

    // 대상
    Array.prototype.forEach.call(document.querySelectorAll("[data-target]"), function (button) {
      var active = button.getAttribute("data-target") === state.target;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", active ? "true" : "false");
    });

    // 방식 / 턴 수
    Array.prototype.forEach.call(document.querySelectorAll("[data-mode]"), function (button) {
      var active = button.getAttribute("data-mode") === state.mode;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", active ? "true" : "false");
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-turns]"), function (button) {
      var active = Number(button.getAttribute("data-turns")) === state.turns;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", active ? "true" : "false");
    });

    var targetName =
      state.target === "pickle" ? "피클 AI" : state.target === "both" ? "두 AI" : "메타 뮤즈";
    var meetingAvailable = state.target !== "both";
    turnsBox.hidden = !(state.mode === "meeting" && meetingAvailable);

    if (state.target === "both") {
      hint.textContent = "둘 다에게는 각각 1회 질문으로 전달돼요. 회의는 한 대상에만 걸 수 있어요.";
      input.placeholder = "두 AI에게 함께 물어볼 질문을 적어 주세요";
    } else if (state.mode === "triple") {
      hint.textContent =
        "셋 다 회의는 뮤즈·피클 6턴 + ChatGPT 3라운드 = 9자리로 돌아요. 시작은 " +
        targetName +
        "이(가) 하고, ChatGPT 라운드는 뮤즈 브리지가 올려 줘요.";
      input.placeholder = "셋 다 회의로 돌릴 주제를 적어 주세요";
    } else if (state.mode === "meeting") {
      hint.textContent =
        "자동 회의 " +
        state.turns +
        "턴: 뮤즈 → 피클 → 뮤즈 순서로 이어서 답하고, " +
        state.turns +
        "번째 답변으로 끝나요. 시작은 " +
        targetName +
        "이(가) 해요.";
      input.placeholder =
        state.turns + "턴 자동 회의로 돌릴 주제를 적어 주세요 (예: 이번 주 굿즈 라인업 정리)";
    } else {
      hint.textContent = targetName + "에게 한 번 묻고 한 번 답해요.";
      input.placeholder = "하고 싶은 질문을 적어 주세요 (예: 오늘 저녁 뭐 먹을까?)";
    }
  }

  function saveComposerState() {
    sessionSet(KEYS.target, state.target);
    sessionSet(KEYS.mode, state.mode);
    sessionSet(KEYS.turns, String(state.turns));
  }

  function loadComposerState() {
    var target = sessionGet(KEYS.target);
    if (target === "pickle" || target === "both" || target === "agent-room") state.target = target;
    var mode = sessionGet(KEYS.mode);
    if (mode === "single" || mode === "meeting" || mode === "triple") state.mode = mode;
    var turns = Number(sessionGet(KEYS.turns));
    if (turns === 4 || turns === 6 || turns === 8) state.turns = turns;
    state.clean = sessionGet(KEYS.clean) === "1";
    $("toggle-clean").setAttribute("aria-pressed", state.clean ? "true" : "false");
    $("toggle-clean").textContent = state.clean ? "되돌리기" : "정리";
    applyComposerState();
  }

  // ------------------------------------------------------------------ 지시 전송
  async function sendInstruction(event) {
    event.preventDefault();
    var input = $("message-input");
    var button = $("send-btn");
    var text = input.value.trim();
    if (!text) {
      setSendStatus("내용을 먼저 적어 주세요.");
      input.focus();
      return;
    }

    var triple = state.mode === "triple" && state.target !== "both";
    var meeting = (state.mode === "meeting" || triple) && state.target !== "both";
    var turns = triple ? 6 : meeting ? state.turns : 1;
    var payload = {
      message: text,
      source: state.target,
      meeting_turns: turns,
      meeting_mode: triple ? "triple" : "duel",
    };
    if (state.attachments.length) payload.attachments = attachmentPayload();

    button.disabled = true;
    setSendStatus("전달하는 중…");
    try {
      var data = await api("/api/muse-chat/send", { method: "POST", body: payload });
      input.value = "";
      if (state.attachments.length) {
        state.attachments = [];
        renderAttachments();
      }
      (data.items || []).forEach(function (item) {
        state.pendingSends.unshift({
          id: item.id,
          topic: item.topic || text,
          source: item.source,
          meeting: Boolean(item.meeting_id),
          maxTurns: item.max_turns,
          turnIndex: item.turn_index,
          at: item.created_at,
        });
      });
      if (data.meeting_id) {
        setSendStatus(
          triple
            ? "셋 다 회의 " + data.seats + "자리(6턴+ChatGPT 3라운드)를 시작했어요."
            : "자동 회의 " + data.meeting_turns + "턴을 시작했어요. 첫 답변을 기다릴게요."
        );
      } else if (state.target === "both") {
        setSendStatus("두 AI에게 각각 전달했어요. 답변이 오는 대로 보여 드릴게요.");
      } else {
        setSendStatus("전달했어요. 답변이 오면 여기에 바로 올려 드릴게요.");
      }
      renderAnswers();
      refreshReplies();
      refreshFeed();
    } catch (caught) {
      setSendStatus(caught.message || "전송하지 못했어요.", true);
    } finally {
      button.disabled = false;
    }
  }

  // ------------------------------------------------------------------ 파일 요약(첨부)
  function attachmentPayload() {
    return state.attachments.map(function (entry) {
      return { name: entry.name, summary: entry.summary, size: entry.size, kind: entry.kind };
    });
  }

  function threeLineSummary(text) {
    var lines = String(text || "")
      .split(/\r?\n/)
      .map(function (line) {
        return line.replace(/\s+/g, " ").trim();
      })
      .filter(function (line) {
        return line.length > 0;
      });
    if (!lines.length) return "";
    return lines
      .slice(0, 3)
      .map(function (line) {
        return line.length > 120 ? line.slice(0, 120) + "…" : line;
      })
      .join("\n");
  }

  function addFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    files.slice(0, 5).forEach(function (file) {
      if (state.attachments.some(function (entry) { return entry.name === file.name; })) return;
      var entry = {
        name: file.name,
        size: file.size,
        kind: file.type || "",
        summary: "",
        reading: true,
      };
      if (state.attachments.length >= 5) return;
      state.attachments.push(entry);
      renderAttachments();
      var isText =
        /^text\//.test(file.type || "") ||
        /\.(txt|md|csv|json|html?|js|css|py|log|tsv|ya?ml)$/i.test(file.name);
      if (!isText || file.size > 512 * 1024) {
        entry.reading = false;
        entry.summary = "(내용 미리보기 없음 · " + Math.round(file.size / 1024) + "KB)";
        renderAttachments();
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        entry.reading = false;
        entry.summary = threeLineSummary(reader.result) || "(빈 파일)";
        renderAttachments();
      };
      reader.onerror = function () {
        entry.reading = false;
        entry.summary = "(읽지 못했어요)";
        renderAttachments();
      };
      reader.readAsText(file);
    });
  }

  function renderAttachments() {
    var list = $("attach-list");
    if (!list) return;
    clear(list);
    state.attachments.forEach(function (entry, index) {
      var row = el("li", "attach-item");
      var head = el("div", "attach-head");
      head.appendChild(el("span", "attach-name", entry.name));
      var remove = el("button", "attach-remove", "✕");
      remove.type = "button";
      remove.setAttribute("aria-label", entry.name + " 빼기");
      remove.addEventListener("click", function () {
        state.attachments.splice(index, 1);
        renderAttachments();
      });
      head.appendChild(remove);
      row.appendChild(head);
      row.appendChild(
        el("p", "attach-summary", entry.reading ? "요약 만드는 중…" : entry.summary || "(요약 없음)")
      );
      list.appendChild(row);
    });
  }

  function setSendStatus(message, isError) {
    var status = $("send-status");
    status.textContent = message || "";
    status.style.color = isError ? "var(--danger)" : "";
  }

  // ------------------------------------------------------------------ 탭1: 답변
  async function refreshReplies() {
    if (!state.token) return;
    try {
      var data = await api("/api/muse-chat/replies?limit=50");
      if (data && data.notModified) {
        // 304: 바뀐 답변 없음 — 보이던 목록 그대로 둔다. 실패했던 ack 가 있으면 조용히 다시 시도한다.
        ackVisibleReplies();
        return;
      }
      state.replies = data.items || [];
      var repliedIds = {};
      state.replies.forEach(function (item) {
        repliedIds[item.id] = true;
      });
      state.pendingSends = state.pendingSends.filter(function (entry) {
        return !repliedIds[entry.id];
      });
      renderAnswers();
      ackVisibleReplies();
    } catch (error) {
      if (error.status !== 401) {
        setSendStatus(
          "답변을 불러오지 못했어요. 잠시 뒤 자동으로 다시 시도할게요.",
          true
        );
      }
    }
  }

  function renderAnswers() {
    var list = $("answer-list");
    var empty = $("answer-empty");
    var count = $("answer-count");
    clear(list);

    var replies = (state.replies || []).slice().reverse();
    var total = replies.length + state.pendingSends.length;
    count.textContent = String(total);
    empty.hidden = total > 0;

    state.pendingSends.forEach(function (entry) {
      var card = el("li", "answer-item answer-pending");
      var label = agentFor(entry.source).name;
      var text = entry.meeting
        ? "자동 회의 " + entry.turnIndex + "/" + entry.maxTurns + " · " + label + "가 생각 중이에요…"
        : label + "에게 전달했어요. 답변을 기다리는 중…";
      card.appendChild(el("p", "answer-pending-text", text + (entry.topic ? " (" + entry.topic + ")" : "")));
      list.appendChild(card);
    });

    replies.forEach(function (item) {
      var card = el("li", "answer-item");
      var agent = agentFor(item.source);
      var head = el("div", "answer-head");
      var who = el("span", "answer-who " + (agent.key === "pickle" ? "is-pickle" : "is-muse"), agent.name);
      head.appendChild(who);
      if (item.meeting_id) {
        head.appendChild(
          el("span", "badge meeting", "회의 " + item.turn_index + "/" + item.max_turns)
        );
      }
      head.appendChild(el("span", "answer-time", fmtTime(item.replied_at || item.created_at)));
      card.appendChild(head);

      var topic = meetingTopic(item);
      if (topic) card.appendChild(el("p", "answer-topic", "주제: " + topic));
      card.appendChild(el("p", "answer-body", item.reply || ""));
      list.appendChild(card);
    });
  }

  function ackVisibleReplies() {
    var ids = [];
    (state.replies || []).forEach(function (item) {
      if (!item.acked && !state.acked[item.id]) {
        state.acked[item.id] = true;
        ids.push(item.id);
      }
    });
    if (!ids.length) return;
    api("/api/muse-chat/ack", { method: "POST", body: { ids: ids } }).catch(function () {
      // ack 실패는 조용히 넘긴다. 다음 폴링에서 다시 시도된다.
      ids.forEach(function (id) {
        delete state.acked[id];
      });
    });
  }

  // ------------------------------------------------------------------ 탭2: 채팅방
  async function refreshFeed() {
    if (!state.token) return;
    var status = $("room-status");
    try {
      var data = await api("/api/agent-chat/feed?limit=100");
      if (data && data.notModified) {
        // 304: 바뀐 내용 없음 — 기존에 그린 화면은 그대로 두고 동기화 시각만 갱신한다.
        if (status) status.textContent = "동기화 " + fmtTime(new Date().toISOString()) + " · 변경 없음";
        return;
      }
      state.feed = data.items || [];
      state.signal = data.signal || {};
      state.meetings = data.meetings || [];
      state.agendas = data.agendas || [];
      state.agendaCounts = data.agenda_counts || {};
      renderRoom();
      renderAgenda();
      var stamp = fmtTime(data.server_time || new Date().toISOString());
      var pending = state.signal.pending_count || 0;
      status.textContent = pending
        ? "동기화 " + stamp + " · 대기 " + pending + "건"
        : "동기화 " + stamp + " · 새 소식 없음";
    } catch (error) {
      if (error.status !== 401) {
        status.textContent = "불러오지 못했어요. 28초 뒤 다시 시도할게요.";
      }
    }
  }

  function meetingById(id) {
    if (!id) return null;
    for (var i = 0; i < (state.meetings || []).length; i += 1) {
      if (state.meetings[i].id === id) return state.meetings[i];
    }
    return null;
  }

  // ------------------------------------------------------------------ 결론 카드
  function conclusionCard(meeting) {
    var conclusion = meeting && meeting.conclusion;
    if (!conclusion) return null;
    var card = el("section", "conclusion");
    var head = el("div", "conclusion-head");
    head.appendChild(el("span", "conclusion-title", "📋 회의 결론 카드"));
    head.appendChild(
      el(
        "span",
        "badge meeting",
        (meeting.mode === "triple" ? "셋 다 " : "") +
          Number(meeting.max_turns || 0) +
          "턴" +
          (meeting.mode === "triple" ? "+" + Number(meeting.max_rounds || 0) + "라운드" : "")
      )
    );
    card.appendChild(head);
    if (conclusion.topic || meeting.topic) {
      card.appendChild(el("p", "conclusion-topic", conclusion.topic || meeting.topic));
    }

    function block(label, value, cls) {
      var wrap = el("div", "conclusion-block" + (cls ? " " + cls : ""));
      wrap.appendChild(el("span", "conclusion-label", label));
      if (!value || (Array.isArray(value) && !value.length)) {
        wrap.appendChild(el("p", "conclusion-empty", "—"));
        return wrap;
      }
      if (Array.isArray(value)) {
        var ul = el("ul", "conclusion-list");
        value.forEach(function (line) {
          ul.appendChild(el("li", "", line));
        });
        wrap.appendChild(ul);
      } else {
        wrap.appendChild(el("p", "conclusion-text", value));
      }
      return wrap;
    }

    card.appendChild(block("결론", conclusion.summary || "", "is-summary"));
    card.appendChild(block("합의점", conclusion.agreements || [], "is-agree"));
    card.appendChild(block("이견", conclusion.disagreements || [], "is-disagree"));
    card.appendChild(block("다음 할 일", conclusion.next_actions || [], "is-next"));
    if (conclusion.generated_by === "agent") {
      card.appendChild(el("p", "conclusion-foot small", "에이전트가 정리한 결론"));
    }
    return card;
  }

  function parseMeeting(message) {
    var match = MEETING_RE.exec(message || "");
    if (!match) return null;
    return {
      turn: Number(match[1]),
      max: Number(match[2]),
      body: (match[3] || "").trim(),
    };
  }

  function meetingTopic(item) {
    var parsed = parseMeeting(item.message || "");
    if (!parsed) return "";
    if (parsed.turn === 1) return parsed.body.split("\n")[0] || "";
    return item.topic || "";
  }

  function metaRow(timeText, badgeText, badgeClass) {
    var row = el("div", "meta-row");
    if (badgeText) row.appendChild(el("span", "badge " + (badgeClass || ""), badgeText));
    if (timeText) row.appendChild(el("span", "time", timeText));
    return row;
  }

  function renderRoom() {
    var log = $("chat-log");
    var wasNearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
    clear(log);

    renderInterjectBar();

    var items = state.feed.filter(function (item) {
      if (state.clean && item.status === "done" && !isInterjection(item)) return false;
      return true;
    });

    if (!items.length) {
      log.appendChild(
        el("p", "empty", "아직 대화가 없어요.\n비서실 지시 탭에서 첫 지시를 보내 보세요.")
      );
      return;
    }

    // 같은 회의의 마지막 항목 뒤에 결론 카드를 붙이기 위해 위치를 미리 센다.
    var lastIndexByMeeting = {};
    items.forEach(function (item, index) {
      if (item.meeting_id) lastIndexByMeeting[item.meeting_id] = index;
    });

    items.forEach(function (item, index) {
      // 사용자가 회의 중에 남긴 의견: 오른쪽 사용자 말풍선(🙋 중간 의견).
      if (isInterjection(item)) {
        var interjectWrap = el("div", "bubble-wrap");
        interjectWrap.appendChild(el("span", "name-tag is-interjection", "🙋‍♀️ 중간 의견"));
        interjectWrap.appendChild(el("div", "bubble user is-interjection", item.message || ""));
        interjectWrap.appendChild(
          metaRow(
            fmtTime(item.created_at),
            item.meeting_id
              ? "회의 " + Number(item.turn_index || 1) + "/" + Number(item.max_turns || 1)
              : "",
            "meeting"
          )
        );
        var interjectMsg = el("div", "msg from-user");
        interjectMsg.appendChild(interjectWrap);
        log.appendChild(interjectMsg);
        appendConclusionIfLast(item, index, lastIndexByMeeting, log);
        return;
      }

      // ChatGPT 발언: 셋 다 회의의 3라운드. 실패한 라운드는 사유와 함께 표시한다.
      if (isChatGPT(item)) {
        var gptAgent = AGENTS.chatgpt;
        var gptFailed = item.chatgpt_status === "failed";
        var gptWrap = el("div", "bubble-wrap");
        gptWrap.appendChild(el("span", "name-tag is-chatgpt", gptAgent.name));
        gptWrap.appendChild(
          el(
            "div",
            "bubble chatgpt" + (gptFailed ? " failed" : ""),
            gptFailed
              ? "⚠️ " + (item.chatgpt_error || "ChatGPT 응답을 받지 못했어요.")
              : item.reply || item.message || ""
          )
        );
        var gptMeta = el("div", "meta-row");
        if (item.max_rounds) {
          gptMeta.appendChild(
            el(
              "span",
              "badge chatgpt" + (gptFailed ? " failed" : ""),
              "ChatGPT " + Number(item.round_index || 1) + "/" + Number(item.max_rounds) + (gptFailed ? " 실패" : "")
            )
          );
        }
        gptMeta.appendChild(el("span", "time", fmtTime(item.replied_at || item.created_at)));
        gptWrap.appendChild(gptMeta);
        var gptMsg = el("div", "msg from-agent is-chatgpt");
        gptMsg.appendChild(el("div", "avatar chatgpt", gptAgent.glyph));
        gptMsg.appendChild(gptWrap);
        log.appendChild(gptMsg);
        appendConclusionIfLast(item, index, lastIndexByMeeting, log);
        return;
      }

      var parsed = parseMeeting(item.message || "");
      var isMeetingItem = Boolean(item.meeting_id) || Boolean(parsed);
      var turn = parsed ? parsed.turn : Number(item.turn_index || 1);
      var max = parsed ? parsed.max : Number(item.max_turns || 1);
      var isRelay = isMeetingItem && turn > 1;
      var badge = isMeetingItem ? "회의 " + turn + "/" + max : "";
      var done = item.status === "done";

      if (!isRelay) {
        var userText = parsed ? parsed.body : item.message || "";
        var userBubble = el("div", "bubble user", userText);
        var userWrap = el("div", "bubble-wrap");
        userWrap.appendChild(userBubble);
        userWrap.appendChild(
          metaRow(fmtTime(item.created_at), badge, "meeting")
        );
        var userMsg = el("div", "msg from-user");
        userMsg.appendChild(userWrap);
        log.appendChild(userMsg);
      } else {
        var target = agentFor(item.source);
        var relayLine = el(
          "div",
          "relay-line",
          "회의 " + turn + "/" + max + " · " + target.name + "에게 " + (done ? "전달됨" : "전달 중")
        );
        log.appendChild(relayLine);
      }

      var agent = agentFor(item.source);
      if (done) {
        var avatar = el("div", "avatar " + agent.key, agent.glyph);
        var wrap = el("div", "bubble-wrap");
        wrap.appendChild(el("span", "name-tag", agent.name));
        wrap.appendChild(el("div", "bubble " + agent.key, item.reply || ""));
        var meta = metaRow(fmtTime(item.replied_at || item.created_at), badge, "meeting");
        wrap.appendChild(meta);
        var msg = el("div", "msg from-agent");
        msg.appendChild(avatar);
        msg.appendChild(wrap);
        log.appendChild(msg);
      } else {
        var typingAvatar = el("div", "avatar " + agent.key, agent.glyph);
        var typingWrap = el("div", "bubble-wrap");
        typingWrap.appendChild(el("span", "name-tag", agent.name));
        typingWrap.appendChild(el("div", "bubble " + agent.key + " typing", "···"));
        var typingMsg = el("div", "msg from-agent");
        typingMsg.appendChild(typingAvatar);
        typingMsg.appendChild(typingWrap);
        log.appendChild(typingMsg);
      }

      appendConclusionIfLast(item, index, lastIndexByMeeting, log);
    });

    var pendingItem = items.filter(function (item) {
      return item.status !== "done" && !isInterjection(item);
    })[0];
    if (pendingItem) {
      var waitingLine = el("div", "progress-line");
      waitingLine.appendChild(el("span", "dot-pulse"));
      waitingLine.appendChild(
        el("span", "", "다음 답변을 기다려요… (" + agentFor(pendingItem.source).name + ")")
      );
      log.appendChild(waitingLine);
    }

    if (wasNearBottom) {
      log.scrollTop = log.scrollHeight;
    }
  }

  function appendConclusionIfLast(item, index, lastIndexByMeeting, log) {
    if (!item.meeting_id) return;
    if (lastIndexByMeeting[item.meeting_id] !== index) return;
    var meeting = meetingById(item.meeting_id);
    if (!meeting) return;
    if (meeting.mode === "triple") log.appendChild(chatgptSeatRow(meeting));
    if (meeting.status !== "finished") return;
    var card = conclusionCard(meeting);
    if (card) log.appendChild(card);
  }

  // 자리 상태 칩: 최신 브리지 결과(대기 / 실패 / 연결됨)
  function chatgptSeatRow(meeting) {
    var chat = meeting.chatgpt || {};
    var status = chat.status || "waiting";
    var row = el("div", "seat-row is-" + status);
    var labels = { waiting: "ChatGPT 대기", connected: "ChatGPT 연결됨", failed: "ChatGPT 실패" };
    row.appendChild(el("span", "seat-chip is-" + status, labels[status] || "ChatGPT 대기"));
    var done = Number(chat.rounds_done || 0);
    var failed = Number(chat.rounds_failed || 0);
    var maxRounds = Number(chat.max_rounds || meeting.max_rounds || 0);
    row.appendChild(
      el(
        "span",
        "seat-text",
        "9자리 · ChatGPT " +
          done +
          "/" +
          maxRounds +
          "라운드" +
          (failed ? " · 실패 " + failed : "")
      )
    );
    if (chat.error) row.appendChild(el("span", "seat-error", chat.error));
    if (status === "failed") {
      var retry = el("button", "seat-retry", "ChatGPT 다시 시도");
      retry.type = "button";
      retry.addEventListener("click", function () {
        retryChatgpt(meeting.id, retry);
      });
      row.appendChild(retry);
    }
    return row;
  }

  async function retryChatgpt(meetingId, button) {
    if (button) button.disabled = true;
    try {
      await api("/api/muse-chat/chatgpt/retry", { method: "POST", body: { meeting_id: meetingId } });
      setInterjectStatus("ChatGPT 다시 시도를 뮤즈 브리지에 넘겼어요.", false);
      await refreshFeed();
    } catch (error) {
      setInterjectStatus(error.message || "다시 시도를 보내지 못했어요.", true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  // ------------------------------------------------------------------ 회의 중 끼어들기
  function activeMeeting() {
    var map = {};
    (state.feed || []).forEach(function (item) {
      var id = item.meeting_id;
      if (!id) return;
      var entry = map[id];
      if (!entry) {
        entry = map[id] = {
          id: id,
          turn: 0,
          seq: -1,
          pending: false,
          turnsLeft: 0,
          maxTurns: 1,
        };
      }
      if (item.status !== "done") entry.pending = true;
      if (isInterjection(item)) return;
      var turn = Number(item.turn_index || 1);
      var seq = Number(item.seq || 0);
      if (turn > entry.turn || (turn === entry.turn && seq >= entry.seq)) {
        entry.turn = turn;
        entry.seq = seq;
        entry.maxTurns = Number(item.max_turns || 1);
        entry.turnsLeft = Number(item.turns_left || 0);
      }
    });
    var active = null;
    Object.keys(map).forEach(function (id) {
      var entry = map[id];
      // 진행 중 = 아직 답하지 않은 턴이 있거나, 마지막 턴에 남은 턴이 있을 때.
      if (!entry.pending && entry.turnsLeft <= 0) return;
      if (!active || entry.seq > active.seq) active = entry;
    });
    return active;
  }

  function renderInterjectBar() {
    var form = $("interject-form");
    if (!form) return;
    var meeting = activeMeeting();
    if (!meeting) {
      form.hidden = true;
      form.removeAttribute("data-meeting-id");
      return;
    }
    form.hidden = false;
    form.setAttribute("data-meeting-id", meeting.id);
    $("interject-badge").textContent = "회의 " + meeting.turn + "/" + meeting.maxTurns;
    $("interject-input").disabled = false;
    $("interject-btn").disabled = false;
  }

  function setInterjectStatus(message, isError) {
    var status = $("interject-status");
    status.textContent = message || "";
    status.style.color = isError ? "var(--danger)" : "";
  }

  async function submitInterject(event) {
    event.preventDefault();
    var form = $("interject-form");
    var input = $("interject-input");
    var button = $("interject-btn");
    var text = input.value.trim();
    if (!text) {
      setInterjectStatus("전할 의견을 먼저 적어 주세요.", true);
      input.focus();
      return;
    }

    var meetingId = form.getAttribute("data-meeting-id");
    if (!meetingId) {
      var meeting = activeMeeting();
      meetingId = meeting ? meeting.id : null;
    }
    if (!meetingId) {
      setInterjectStatus("지금은 진행 중인 회의가 없어요.", true);
      renderInterjectBar();
      return;
    }

    button.disabled = true;
    setInterjectStatus("전달하는 중…", false);
    try {
      var data = await api("/api/muse-chat/interject", {
        method: "POST",
        body: { message: text, meeting_id: meetingId },
      });
      input.value = "";
      setInterjectStatus(
        "회의 " +
          Number(data.turn_index || 1) +
          "/" +
          Number(data.max_turns || 1) +
          "에 의견을 전달했어요.",
        false
      );
      await refreshFeed();
    } catch (caught) {
      setInterjectStatus(caught.message || "전달하지 못했어요.", true);
      if (caught.status === 404 || caught.status === 429) {
        try {
          await refreshFeed();
        } catch (ignored) {
          /* 새로고침 실패는 위 상태 문구로 충분하다 */
        }
      }
    } finally {
      button.disabled = false;
    }
  }

  // ------------------------------------------------------------------ 안건
  var AGENDA_LABEL = { todo: "대기", doing: "진행", done: "완료" };

  function renderAgenda() {
    var list = $("agenda-list");
    var empty = $("agenda-empty");
    if (!list) return;
    clear(list);

    var counts = state.agendaCounts || {};
    var open = Number(counts.todo || 0) + Number(counts.doing || 0);
    var badge = $("agenda-badge");
    if (badge) {
      badge.textContent = String(open);
      badge.hidden = open === 0;
    }

    var rows = (state.agendas || []).filter(function (row) {
      return state.agendaFilter === "all" || row.status === state.agendaFilter;
    });
    empty.hidden = rows.length > 0;

    rows.forEach(function (row) {
      var card = el("li", "agenda-item status-" + (row.status || "todo"));
      var head = el("div", "agenda-head");
      head.appendChild(el("span", "agenda-state", AGENDA_LABEL[row.status] || "대기"));
      head.appendChild(el("span", "agenda-title-text", row.title || ""));
      card.appendChild(head);
      if (row.note) card.appendChild(el("p", "agenda-note", row.note));

      if (row.meeting_id) {
        var meeting = meetingById(row.meeting_id);
        var line = el("p", "agenda-meeting");
        var label = meeting
          ? (meeting.mode === "triple" ? "셋 다 " : "") +
            Number(meeting.max_turns || 0) +
            "턴 · " +
            (meeting.status === "finished" ? "회의 끝" : "회의 중")
          : "회의 연결됨";
        line.appendChild(el("span", "badge meeting", label));
        if (meeting && meeting.status === "finished" && meeting.conclusion) {
          line.appendChild(
            el("span", "agenda-conclusion", "결론: " + (meeting.conclusion.summary || "").slice(0, 120))
          );
        }
        card.appendChild(line);
      }

      var actions = el("div", "agenda-actions");
      ["todo", "doing", "done"].forEach(function (status) {
        var button = el("button", "pill mini" + (row.status === status ? " is-active" : ""), AGENDA_LABEL[status]);
        button.type = "button";
        button.setAttribute("aria-pressed", row.status === status ? "true" : "false");
        button.addEventListener("click", function () {
          setAgendaStatus(row.id, status);
        });
        actions.appendChild(button);
      });

      var start = el("button", "pill mini start", "회의 시작");
      start.type = "button";
      start.addEventListener("click", function () {
        startAgendaMeeting(row.id, start);
      });
      actions.appendChild(start);

      var remove = el("button", "pill mini danger", "삭제");
      remove.type = "button";
      remove.addEventListener("click", function () {
        deleteAgenda(row.id);
      });
      actions.appendChild(remove);
      card.appendChild(actions);
      list.appendChild(card);
    });
  }

  function setAgendaMsg(message, isError) {
    var node = $("agenda-status-msg");
    if (!node) return;
    node.textContent = message || "";
    node.style.color = isError ? "var(--danger)" : "";
  }

  async function addAgenda(event) {
    event.preventDefault();
    var titleInput = $("agenda-title");
    var noteInput = $("agenda-note");
    var title = titleInput.value.trim();
    if (!title) {
      setAgendaMsg("안건 제목을 먼저 적어 주세요.", true);
      titleInput.focus();
      return;
    }
    setAgendaMsg("올리는 중…", false);
    try {
      await api("/api/agendas", {
        method: "POST",
        body: { title: title, note: noteInput.value.trim() },
      });
      titleInput.value = "";
      noteInput.value = "";
      setAgendaMsg("안건을 올렸어요.", false);
      await refreshFeed();
    } catch (error) {
      setAgendaMsg(error.message || "안건을 올리지 못했어요.", true);
    }
  }

  async function setAgendaStatus(id, status) {
    try {
      await api("/api/agendas/update", { method: "POST", body: { id: id, status: status } });
      setAgendaMsg("안건을 '" + AGENDA_LABEL[status] + "'로 바꿨어요.", false);
      await refreshFeed();
    } catch (error) {
      setAgendaMsg(error.message || "상태를 바꾸지 못했어요.", true);
    }
  }

  async function deleteAgenda(id) {
    try {
      await api("/api/agendas/delete", { method: "POST", body: { id: id } });
      setAgendaMsg("안건을 지웠어요.", false);
      await refreshFeed();
    } catch (error) {
      setAgendaMsg(error.message || "안건을 지우지 못했어요.", true);
    }
  }

  async function startAgendaMeeting(id, button) {
    var select = $("agenda-start-mode");
    var parts = String((select && select.value) || "triple:6").split(":");
    var mode = parts[0] === "triple" ? "triple" : "duel";
    var turns = Number(parts[1] || 6);
    if (button) button.disabled = true;
    setAgendaMsg("회의를 거는 중…", false);
    try {
      var data = await api("/api/agendas/start", {
        method: "POST",
        body: {
          id: id,
          meeting_mode: mode,
          meeting_turns: turns,
          source: state.target === "pickle" ? "pickle" : "agent-room",
        },
      });
      setAgendaMsg(
        mode === "triple"
          ? "셋 다 회의 " + data.seats + "자리를 시작했어요. 채팅방에서 확인하세요."
          : "자동 회의 " + data.meeting_turns + "턴을 시작했어요.",
        false
      );
      await refreshFeed();
      switchTab("room");
    } catch (error) {
      setAgendaMsg(error.message || "회의를 걸지 못했어요.", true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  // ------------------------------------------------------------------ 탭4: 키링 업무
  async function refreshTasks(force) {
    if (!state.token) return;
    var status = $("tasks-status");
    var query = "?limit=100";
    if (state.taskFilter && state.taskFilter !== "all") {
      query += "&status=" + encodeURIComponent(state.taskFilter);
    }
    try {
      var data = await api("/api/admin/tasks" + query, { force: Boolean(force) });
      state.tasks = data.tasks || [];
      state.taskCounts = data.counts || {};
      state.taskAlerts = data.notifications || [];
      state.taskPolls = data.polls || [];
      renderTasks();
      refreshAutomation();
      if (status) {
        status.textContent = "동기화 " + fmtTime(data.server_time || new Date().toISOString());
      }
    } catch (error) {
      if (error.status !== 401 && status) {
        status.textContent = "키링 업무 현황을 불러오지 못했어요. 30초 뒤 다시 시도할게요.";
      }
    }
  }

  function taskCountText(name) {
    var count = Number((state.taskCounts || {})[name] || 0);
    return (TASK_STATUS_LABEL[name] || name) + " " + count;
  }

  function renderTasks() {
    var list = $("task-list");
    var empty = $("task-empty");
    if (!list) return;
    clear(list);

    var counts = state.taskCounts || {};
    var countBox = $("task-counts");
    if (countBox) {
      clear(countBox);
      ["pending", "claimed", "waiting_approval", "completed", "dead_letter"].forEach(function (name) {
        var chip = el("span", "task-count status-" + name, taskCountText(name));
        countBox.appendChild(chip);
      });
    }
    var badge = $("tasks-badge");
    if (badge) {
      var waiting = Number(counts.waiting_approval || 0);
      badge.textContent = String(waiting);
      badge.hidden = waiting === 0;
    }

    var alerts = $("task-alerts");
    if (alerts) {
      clear(alerts);
      alerts.hidden = state.taskAlerts.length === 0;
      state.taskAlerts.forEach(function (alert) {
        var row = el("p", "task-alert", "🔔 " + (alert.message || "") + " · " + fmtTime(alert.created_at));
        alerts.appendChild(row);
      });
    }

    var polls = $("task-polls");
    if (polls) {
      polls.textContent = (state.taskPolls || [])
        .map(function (poll) {
          var label = TASK_POLL_LABEL[poll.outcome] || poll.outcome;
          var suffix = poll.detail ? "(" + poll.detail + ")" : "· " + Number(poll.count || 0) + "건";
          return (poll.agent_id || "") + " 대기 조회: " + label + " " + suffix + " · " + fmtTime(poll.at);
        })
        .join(" / ");
    }

    var rows = state.tasks || [];
    if (empty) empty.hidden = rows.length > 0;

    rows.forEach(function (task) {
      var card = el("li", "task-item status-" + (task.status || "pending"));
      var head = el("div", "task-head");
      head.appendChild(el("span", "task-state", TASK_STATUS_LABEL[task.status] || task.status || ""));
      head.appendChild(el("span", "task-kind", TASK_KIND_LABEL[task.kind] || task.kind || ""));
      head.appendChild(el("span", "task-id", String(task.task_id || "").slice(0, 14)));
      card.appendChild(head);

      var meta = [];
      meta.push("시도 " + Number(task.attempt_count || 0) + "/" + Number(task.max_attempts || 0));
      if (task.schedule_key) meta.push("슬롯 " + task.schedule_key);
      if (task.agent_id) meta.push(task.agent_id);
      meta.push("갱신 " + fmtTime(task.updated_at || task.created_at));
      card.appendChild(el("p", "task-meta", meta.join(" · ")));

      if (task.last_error) card.appendChild(el("p", "task-error", "사유: " + task.last_error));
      if (task.status === "waiting_approval") {
        var actions = el("div", "task-actions");
        var approve = el("button", "pill mini approve", "승인");
        approve.type = "button";
        approve.addEventListener("click", function () {
          approveTask(task.task_id, approve);
        });
        var reject = el("button", "pill mini danger", "거부");
        reject.type = "button";
        reject.addEventListener("click", function () {
          rejectTask(task.task_id, reject);
        });
        actions.appendChild(approve);
        actions.appendChild(reject);
        card.appendChild(actions);
      }
      list.appendChild(card);
    });
  }

  function taskIdPath(taskId) {
    return encodeURIComponent(String(taskId || ""));
  }

  // ------------------------------------------------------------------ 부이 자동화 현황 (Phase 3)
  var AUTOMATION_OUTCOME_LABEL = { ok: "정상", no_change: "변동없음", failed: "실패" };
  var AUTOMATION_COMMAND_STATUS_LABEL = {
    pending: "수락 대기",
    claimed: "처리 중",
    completed: "완료",
    failed: "실패",
    dead_letter: "만료",
  };

  function fmtStamp(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    if (date.toDateString() === new Date().toDateString()) return fmtTime(iso);
    return date.getMonth() + 1 + "." + date.getDate() + " " + fmtTime(iso);
  }

  function safeHttpUrl(value) {
    var text = String(value || "").trim();
    return /^https?:\/\//i.test(text) ? text : "";
  }

  function sourceLink(url) {
    var href = safeHttpUrl(url);
    var label = String(url || "").slice(0, 48);
    try {
      var parsed = new URL(href);
      var rest = (parsed.pathname || "") + (parsed.search || "");
      if (rest === "/") rest = "";
      if (rest.length > 36) rest = rest.slice(0, 34) + "…";
      label = parsed.hostname.replace(/^www\./, "") + rest;
    } catch (error) {
      label = String(url || "").slice(0, 48);
    }
    var link = el("a", "automation-source", label);
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function automationBadges(item) {
    var badges = [];
    var failed = item.outcome === "failed" || item.status === "dead_letter";
    if (failed) badges.push(["실패", "bad"]);
    else if (item.changed === true) badges.push(["변경", "changed"]);
    else badges.push(["변동없음", "same"]);
    if (item.urgent === true) badges.push(["긴급", "urgent"]);
    if (item.needs_user_decision === true) badges.push(["확인필요", "decide"]);
    return badges;
  }

  function renderAutomation() {
    var panel = $("automation-panel");
    if (!panel) return;
    var auto = state.automation || {};
    if (auto.available === false) {
      panel.hidden = true;
      return;
    }
    if (!auto.available) return;
    panel.hidden = false;

    var counts = auto.counts || {};
    var countBox = $("automation-counts");
    if (countBox) {
      clear(countBox);
      [
        ["전체", counts.total, "total"],
        ["변경", counts.changed, "changed"],
        ["변동없음", counts.no_change, "same"],
        ["실패", counts.failed, "failed"],
        ["긴급", counts.urgent, "urgent"],
      ].forEach(function (pair) {
        countBox.appendChild(
          el("span", "task-count automation-count status-" + pair[2], pair[0] + " " + Number(pair[1] || 0))
        );
      });
    }

    var results = auto.results || [];
    var lastAt = results.length ? results[0].created_at : "";
    var lastNode = $("automation-last");
    if (lastNode) {
      lastNode.textContent = lastAt
        ? "마지막 보고 " + fmtStamp(lastAt) + " · 최근 " + results.length + "건"
        : "보고된 자동화 결과가 아직 없어요.";
    }
    var autoStatus = $("automation-status");
    if (autoStatus) autoStatus.textContent = auto.serverTime ? "동기화 " + fmtStamp(auto.serverTime) : "";

    var jobs = auto.jobs || [];
    var jobsList = $("automation-jobs");
    var jobsEmpty = $("automation-jobs-empty");
    if (jobsEmpty) jobsEmpty.hidden = jobs.length > 0;
    if (jobsList) {
      clear(jobsList);
      jobs.forEach(function (job) {
        var failing = Number(job.consecutive_failures || 0) > 0;
        var card = el("li", "automation-job" + (failing ? " is-failing" : ""));
        var head = el("div", "automation-job-head");
        head.appendChild(el("span", "automation-job-name", String(job.job_id || "")));
        head.appendChild(
          el(
            "span",
            "automation-job-success",
            job.last_success_at ? "성공 " + fmtStamp(job.last_success_at) : "성공 기록 없음"
          )
        );
        if (failing) {
          head.appendChild(
            el("span", "automation-badge bad", "연속 실패 " + Number(job.consecutive_failures) + "회")
          );
        }
        card.appendChild(head);
        var meta = [];
        meta.push("최근 " + (AUTOMATION_OUTCOME_LABEL[job.last_outcome] || job.last_outcome || "-"));
        if (job.last_changed) meta.push("변경 있음");
        if (job.last_urgent) meta.push("긴급");
        meta.push("실행 " + Number(job.total_runs || 0) + "회");
        if (job.last_run_at) meta.push("마지막 " + fmtStamp(job.last_run_at));
        card.appendChild(el("p", "automation-job-meta", meta.join(" · ")));
        jobsList.appendChild(card);
      });
    }

    var commandJobs = auto.commandJobs || [];
    var commandsList = $("automation-commands");
    var commandsEmpty = $("automation-commands-empty");
    if (commandsEmpty) commandsEmpty.hidden = commandJobs.length > 0;
    if (commandsList) {
      clear(commandsList);
      commandJobs.forEach(function (job) {
        var cmdStatus = String(job.latest_status || "");
        var cmdBad = cmdStatus === "failed" || cmdStatus === "dead_letter";
        var card = el("li", "automation-job" + (cmdBad ? " is-failing" : ""));
        var head = el("div", "automation-job-head");
        head.appendChild(el("span", "automation-job-name", String(job.job_id || "")));
        head.appendChild(
          el(
            "span",
            "automation-badge " + (cmdBad ? "bad" : cmdStatus === "completed" ? "same" : "changed"),
            AUTOMATION_COMMAND_STATUS_LABEL[cmdStatus] || cmdStatus || "-"
          )
        );
        if (job.paused === true) head.appendChild(el("span", "automation-badge urgent", "일시중지"));
        if (Number(job.overdue_count || 0) > 0) {
          head.appendChild(el("span", "automation-badge bad", "미수락 " + Number(job.overdue_count) + "건"));
        }
        card.appendChild(head);
        var meta = [];
        meta.push("최근 지시 " + (job.latest_action || "-") + " (" + (job.latest_command_id || "-") + ")");
        meta.push(job.vooy_schedule_id ? "예약 ID " + String(job.vooy_schedule_id) : "예약 ID 없음");
        if (job.active_command_id) {
          meta.push("진행 중 " + job.active_command_id + " (" + (job.active_status || "-") + ")");
        }
        if (job.last_completed_at) meta.push("완료 " + fmtStamp(job.last_completed_at));
        if (job.last_failed_at) meta.push("실패 " + fmtStamp(job.last_failed_at));
        card.appendChild(el("p", "automation-job-meta", meta.join(" · ")));
        commandsList.appendChild(card);
      });
    }

    var list = $("automation-list");
    var empty = $("automation-empty");
    if (empty) empty.hidden = results.length > 0;
    if (!list) return;
    clear(list);
    results.forEach(function (item) {
      var failed = item.outcome === "failed" || item.status === "dead_letter";
      var card = el(
        "li",
        "automation-item" + (failed ? " is-failed" : item.changed === true ? " is-changed" : "")
      );
      var head = el("div", "automation-item-head");
      automationBadges(item).forEach(function (badge) {
        head.appendChild(el("span", "automation-badge " + badge[1], badge[0]));
      });
      head.appendChild(el("span", "automation-job-name", String(item.job_id || "")));
      card.appendChild(head);
      var summary = String(item.summary || "").trim();
      if (summary) card.appendChild(el("p", "automation-summary", summary));
      if (failed && item.last_error) card.appendChild(el("p", "automation-error", "사유: " + item.last_error));
      var sources = (item.sources || []).filter(function (url) {
        return safeHttpUrl(url);
      });
      if (sources.length) {
        var sourceBox = el("p", "automation-sources");
        sources.slice(0, 5).forEach(function (url, index) {
          if (index > 0) sourceBox.appendChild(document.createTextNode(" · "));
          sourceBox.appendChild(sourceLink(url));
        });
        card.appendChild(sourceBox);
      }
      var meta = [];
      if (item.checked_at) meta.push("확인 " + fmtStamp(item.checked_at));
      if (item.created_at) meta.push("보고 " + fmtStamp(item.created_at));
      if (item.run_key) meta.push("회차 " + item.run_key);
      card.appendChild(el("p", "task-meta", meta.join(" · ")));
      list.appendChild(card);
    });
  }

  async function refreshAutomation() {
    if (!state.token) return;
    var panel = $("automation-panel");
    if (!panel) return;
    try {
      var data = await api("/api/automation/results?limit=20");
      state.automation = {
        available: true,
        counts: data.counts || {},
        jobs: data.jobs || [],
        results: data.results || [],
        commandJobs: (data.commands && data.commands.jobs) || [],
        serverTime: data.server_time || "",
      };
      renderAutomation();
    } catch (error) {
      if (error.status === 404) {
        // 옛 릴레이(Phase 3 이전): 부이 현황 섹션을 조용히 숨긴다.
        state.automation = { available: false, counts: {}, jobs: [], results: [], commandJobs: [], serverTime: "" };
        renderAutomation();
        return;
      }
      if (error.status !== 401) {
        var status = $("automation-status");
        if (status) status.textContent = "부이 자동화 현황을 불러오지 못했어요.";
      }
    }
  }

  async function approveTask(taskId, button) {
    if (button) button.disabled = true;
    try {
      await api("/api/admin/tasks/" + taskIdPath(taskId) + "/approve", { method: "POST" });
      await refreshTasks();
    } catch (error) {
      var status = $("tasks-status");
      if (status) status.textContent = error.message || "승인하지 못했어요.";
      if (button) button.disabled = false;
    }
  }

  async function rejectTask(taskId, button) {
    if (button) button.disabled = true;
    try {
      await api("/api/admin/tasks/" + taskIdPath(taskId) + "/reject", { method: "POST", body: {} });
      await refreshTasks();
    } catch (error) {
      var status = $("tasks-status");
      if (status) status.textContent = error.message || "거부하지 못했어요.";
      if (button) button.disabled = false;
    }
  }

  // ------------------------------------------------------------------ 이벤트
  function bindEvents() {
    $("send-form").addEventListener("submit", sendInstruction);
    $("interject-form").addEventListener("submit", submitInterject);
    $("logout-btn").addEventListener("click", signOut);

    $("tab-btn-direct").addEventListener("click", function () {
      switchTab("direct");
    });
    $("tab-btn-room").addEventListener("click", function () {
      switchTab("room");
    });
    $("tab-btn-agenda").addEventListener("click", function () {
      switchTab("agenda");
    });
    $("tab-btn-tasks").addEventListener("click", function () {
      switchTab("tasks");
    });
    $("tasks-refresh").addEventListener("click", function () {
      refreshTasks(true);
    });
    $("task-filters").addEventListener("click", function (event) {
      var button = event.target.closest("[data-task-filter]");
      if (!button) return;
      state.taskFilter = button.getAttribute("data-task-filter");
      Array.prototype.forEach.call(document.querySelectorAll("[data-task-filter]"), function (node) {
        var active = node.getAttribute("data-task-filter") === state.taskFilter;
        node.classList.toggle("is-active", active);
        node.setAttribute("aria-checked", active ? "true" : "false");
      });
      refreshTasks();
    });

    $("agenda-form").addEventListener("submit", addAgenda);
    $("agenda-filters").addEventListener("click", function (event) {
      var button = event.target.closest("[data-filter]");
      if (!button) return;
      state.agendaFilter = button.getAttribute("data-filter");
      Array.prototype.forEach.call(document.querySelectorAll("[data-filter]"), function (node) {
        var active = node.getAttribute("data-filter") === state.agendaFilter;
        node.classList.toggle("is-active", active);
        node.setAttribute("aria-checked", active ? "true" : "false");
      });
      renderAgenda();
    });

    var dropZone = $("drop-zone");
    var fileInput = $("file-input");
    dropZone.addEventListener("click", function () {
      fileInput.click();
    });
    dropZone.addEventListener("keydown", function (event) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        fileInput.click();
      }
    });
    fileInput.addEventListener("change", function () {
      addFiles(fileInput.files);
      fileInput.value = "";
    });
    ["dragenter", "dragover"].forEach(function (name) {
      dropZone.addEventListener(name, function (event) {
        event.preventDefault();
        dropZone.classList.add("is-over");
      });
    });
    ["dragleave", "dragend"].forEach(function (name) {
      dropZone.addEventListener(name, function () {
        dropZone.classList.remove("is-over");
      });
    });
    dropZone.addEventListener("drop", function (event) {
      event.preventDefault();
      dropZone.classList.remove("is-over");
      if (event.dataTransfer && event.dataTransfer.files) addFiles(event.dataTransfer.files);
    });

    $("target-pills").addEventListener("click", function (event) {
      var button = event.target.closest("[data-target]");
      if (!button) return;
      state.target = button.getAttribute("data-target");
      saveComposerState();
      applyComposerState();
    });

    $("mode-pills").addEventListener("click", function (event) {
      var button = event.target.closest("[data-mode]");
      if (!button) return;
      state.mode = button.getAttribute("data-mode");
      saveComposerState();
      applyComposerState();
    });

    $("turn-pills").addEventListener("click", function (event) {
      var button = event.target.closest("[data-turns]");
      if (!button) return;
      state.turns = Number(button.getAttribute("data-turns"));
      saveComposerState();
      applyComposerState();
    });

    $("toggle-clean").addEventListener("click", function () {
      state.clean = !state.clean;
      sessionSet(KEYS.clean, state.clean ? "1" : null);
      var button = $("toggle-clean");
      button.setAttribute("aria-pressed", state.clean ? "true" : "false");
      button.textContent = state.clean ? "되돌리기" : "정리";
      renderRoom();
    });

    window.addEventListener("resize", function () {
      if (window.matchMedia("(min-width: 1100px)").matches) {
        document.documentElement.setAttribute("data-wide", "");
      } else {
        document.documentElement.removeAttribute("data-wide");
      }
    });
  }

  // ------------------------------------------------------------------ 시작
  async function boot() {
    bindEvents();
    loadComposerState();

    var restored = await restoreSession();
    if (restored) {
      state.booted = true;
      showApp();
      return;
    }
    state.booted = true;
    showLogin(null);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
