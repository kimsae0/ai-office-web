/*
 * AI 비서실 대시보드 (피클 AI × 메타 뮤즈)
 * - 빌드 단계 없음: GitHub Pages 에서 바로 동작
 * - 세션 토큰은 sessionStorage 에만 저장
 * - 탭1: 지시 보내기 + 25초 폴링으로 답변 확인(화면에 띄우면 즉시 ack)
 * - 탭2: 28초마다 피드 동기화, 3인 말풍선, 회의 중계문은 한 줄 배지로 접기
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
  var MEETING_RE = /^\[자동\s*회의\s*(\d+)\s*\/\s*(\d+)(?:\s*max)?\]\s*([\s\S]*)$/;

  var AGENTS = {
    pickle: { key: "pickle", name: "피클 AI", glyph: "ㅍ" },
    muse: { key: "muse", name: "메타 뮤즈", glyph: "뮤" },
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
    return source === "pickle" ? AGENTS.pickle : AGENTS.muse;
  }

  // 사용자가 회의 중에 끼워 넣은 발화(🙋 중간 의견).
  function isInterjection(item) {
    return item.kind === "interjection" || item.source === "user";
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

  async function api(path, options) {
    var opts = options || {};
    var headers = { Accept: "application/json" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.auth !== false && state.token) headers.Authorization = "Bearer " + state.token;

    var response;
    try {
      response = await fetch(baseUrl() + path, {
        method: opts.method || "GET",
        headers: headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        credentials: "omit",
        cache: "no-store",
      });
    } catch (error) {
      throw new ApiError("서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.", 0, null);
    }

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
    switchTab(state.mode === "meeting" ? "room" : "direct");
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
    var isDirect = name === "direct";
    $("tab-direct").hidden = !isDirect;
    $("tab-room").hidden = isDirect;
    $("tab-btn-direct").classList.toggle("is-active", isDirect);
    $("tab-btn-room").classList.toggle("is-active", !isDirect);
    $("tab-btn-direct").setAttribute("aria-selected", isDirect ? "true" : "false");
    $("tab-btn-room").setAttribute("aria-selected", isDirect ? "false" : "true");

    if (isDirect) {
      startPolling("direct");
      refreshReplies();
    } else {
      startPolling("room");
      refreshFeed();
    }
  }

  function startPolling(kind) {
    stopPolling();
    state.pollKind = kind;
    var interval = kind === "direct" ? POLL_DIRECT_MS : POLL_ROOM_MS;
    state.pollTimer = setInterval(function () {
      if (document.hidden) return;
      if (state.pollKind === "direct") refreshReplies();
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
    if (state.pollKind === "room") refreshFeed();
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
    if (mode === "single" || mode === "meeting") state.mode = mode;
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

    var meeting = state.mode === "meeting" && state.target !== "both";
    var payload = {
      message: text,
      source: state.target,
      meeting_turns: meeting ? state.turns : 1,
    };

    button.disabled = true;
    setSendStatus("전달하는 중…");
    try {
      var data = await api("/api/muse-chat/send", { method: "POST", body: payload });
      input.value = "";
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
          "자동 회의 " + data.meeting_turns + "턴을 시작했어요. 첫 답변을 기다릴게요."
        );
      } else if (state.target === "both") {
        setSendStatus("두 AI에게 각각 전달했어요. 답변이 오는 대로 보여 드릴게요.");
      } else {
        setSendStatus("전달했어요. 답변이 오면 여기에 바로 올려 드릴게요.");
      }
      renderAnswers();
      refreshReplies();
    } catch (caught) {
      setSendStatus(caught.message || "전송하지 못했어요.", true);
    } finally {
      button.disabled = false;
    }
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
      state.feed = data.items || [];
      state.signal = data.signal || {};
      renderRoom();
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

    items.forEach(function (item) {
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
