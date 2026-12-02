import { db, ensureAuth, loadQuiz, escapeHtml, describeError } from "./firebase-init.js";
import { SESSION_ID } from "./firebase-config.js";
import {
  ref,
  set,
  update,
  onValue,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

const SESSION_PATH = "sessions/" + SESSION_ID;
const ADMIN_PASSWORD = "не123";
const ADMIN_FLAG = "avalon.admin";

const $ = (id) => document.getElementById(id);

let quiz = null;
let state = null;
let players = null;
let answers = null;
let serverOffset = 0;
let isAdmin = false;
let busy = false;
let tickHandle = null;

const STATUS_LABELS = {
  idle: "Ожидание",
  question: "Идёт вопрос",
  reveal: "Показ ответа",
  finished: "Завершён"
};

/* ---------- Утилиты ---------- */

function serverNow() {
  return Date.now() + serverOffset;
}

function msLeft(startedAt, seconds) {
  if (!startedAt) return seconds * 1000;
  return Math.max(0, startedAt + seconds * 1000 - serverNow());
}

function showScreen(name) {
  document.querySelectorAll(".screen").forEach((el) => {
    el.classList.toggle("is-active", el.id === "screen-" + name);
  });
}

function currentQuestionIndex() {
  return state && typeof state.questionIndex === "number" ? state.questionIndex : 0;
}

function status() {
  return state && state.status ? state.status : "idle";
}

function collectRows() {
  const allAnswers = answers || {};
  const rows = Object.entries(players || {}).map(([pid, player]) => {
    let score = 0;
    let correctCount = 0;
    let answeredCount = 0;

    Object.values(allAnswers).forEach((perPlayer) => {
      const answer = perPlayer && perPlayer[pid];
      if (!answer) return;
      answeredCount += 1;
      if (answer.correct) {
        correctCount += 1;
        score += answer.points || 0;
      }
    });

    const index = currentQuestionIndex();
    const activeStatus = status();
    const current =
      (activeStatus === "question" || activeStatus === "reveal") &&
      allAnswers[index]
        ? allAnswers[index][pid] || null
        : null;

    return {
      pid,
      name: player && player.name ? player.name : "Без имени",
      online: Boolean(player && player.online !== false),
      score,
      correctCount,
      answeredCount,
      current
    };
  });

  rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, "ru"));
  return rows;
}

/* ---------- Рендер ---------- */

function render() {
  if (!isAdmin || !quiz) return;

  const activeStatus = status();
  const index = currentQuestionIndex();
  const rows = collectRows();
  const onlineCount = rows.filter((row) => row.online).length;
  const answeredCount = answers && answers[index] ? Object.keys(answers[index]).length : 0;

  const statusEl = $("statStatus");
  if (statusEl) statusEl.textContent = STATUS_LABELS[activeStatus] || activeStatus;

  const questionEl = $("statQuestion");
  if (questionEl) {
    if (activeStatus === "question" || activeStatus === "reveal") {
      const total = quiz.questions.length;
      const seconds = activeStatus === "question"
        ? Math.ceil(msLeft(state.questionStartedAt, quiz.questionTimeSec) / 1000)
        : Math.ceil(msLeft(state.revealStartedAt, quiz.revealTimeSec) / 1000);
      questionEl.textContent = (index + 1) + " / " + total + " · " + seconds + " с";
    } else {
      questionEl.textContent = "—";
    }
  }

  const onlineEl = $("statOnline");
  if (onlineEl) onlineEl.textContent = String(onlineCount);

  const answeredEl = $("statAnswered");
  if (answeredEl) {
    answeredEl.textContent = activeStatus === "question" || activeStatus === "reveal"
      ? answeredCount + " / " + onlineCount
      : "—";
  }

  const countEl = $("playersCount");
  if (countEl) countEl.textContent = String(rows.length);

  renderTable(rows);
  renderControls(activeStatus, rows);
}

function renderTable(rows) {
  const body = $("playersBody");
  const empty = $("playersEmpty");
  if (!body) return;

  if (!rows.length) {
    body.innerHTML = "";
    if (empty) empty.hidden = false;
    return;
  }

  if (empty) empty.hidden = true;

  body.innerHTML = rows.map((row) => {
    let currentCell = "—";
    if (row.current) {
      const exact = row.current.exact !== undefined
        ? row.current.exact
        : Boolean(row.current.correct);
      if (exact) {
        currentCell = '<span class="tag tag-correct">верно</span>';
      } else if (row.current.correct) {
        currentCell = '<span class="tag tag-partial">частично</span>';
      } else {
        currentCell = '<span class="tag tag-wrong">неверно</span>';
      }
    } else if (status() === "question") {
      currentCell = '<span class="tag tag-waiting">думает</span>';
    }

    return (
      "<tr>" +
        '<td class="player-name">' + escapeHtml(row.name) + "</td>" +
        "<td>" +
          (row.online
            ? '<span class="dot dot-online"></span>онлайн'
            : '<span class="dot dot-offline"></span>офлайн') +
        "</td>" +
        '<td class="player-score">' + row.score + "</td>" +
        "<td>" + row.correctCount + "</td>" +
        "<td>" + currentCell + "</td>" +
      "</tr>"
    );
  }).join("");
}

function renderControls(activeStatus, rows) {
  const reveal = $("revealButton");
  const next = $("nextButton");
  const finish = $("finishButton");
  const exportBtn = $("exportButton");
  const start = $("startButton");
  const hint = $("adminHint");

  if (start) {
    start.textContent = activeStatus === "idle" ? "Запустить квиз" : "Начать заново";
  }
  if (reveal) reveal.disabled = activeStatus !== "question";
  if (next) next.disabled = activeStatus !== "reveal";
  if (finish) finish.disabled = activeStatus === "idle" || activeStatus === "finished";
  if (exportBtn) exportBtn.disabled = rows.length === 0;

  if (hint) {
    if (activeStatus === "idle") {
      hint.textContent = rows.length
        ? "Игроки подключены. Можно запускать квиз."
        : "Пока никто не подключился. Отправьте команде ссылку на экран игрока.";
    } else if (activeStatus === "question") {
      hint.textContent = "Идёт вопрос. «Показать ответ» откроет расшифровку досрочно.";
    } else if (activeStatus === "reveal") {
      hint.textContent = "Читаем расшифровку. Дальше — «Следующий вопрос» или автоматически по таймеру.";
    } else {
      hint.textContent = "Квиз завершён. Можно экспортировать результаты или начать заново.";
    }
  }
}

/* ---------- Управление ---------- */

async function startQuiz() {
  const hasAnswers = answers && Object.keys(answers).length > 0;
  if (hasAnswers && !confirm("Начать заново? Результаты текущей игры будут очищены.")) {
    return;
  }

  await set(ref(db, SESSION_PATH + "/answers"), null);
  await update(ref(db, SESSION_PATH + "/state"), {
    status: "question",
    questionIndex: 0,
    questionStartedAt: serverTimestamp(),
    revealStartedAt: null
  });
}

async function revealAnswer() {
  if (status() !== "question") return;
  await update(ref(db, SESSION_PATH + "/state"), {
    status: "reveal",
    revealStartedAt: serverTimestamp()
  });
}

async function nextQuestion() {
  if (!quiz) return;

  const index = currentQuestionIndex();
  if (index + 1 < quiz.questions.length) {
    await update(ref(db, SESSION_PATH + "/state"), {
      status: "question",
      questionIndex: index + 1,
      questionStartedAt: serverTimestamp(),
      revealStartedAt: null
    });
  } else {
    await update(ref(db, SESSION_PATH + "/state"), { status: "finished" });
  }
}

async function finishQuiz() {
  if (status() === "idle" || status() === "finished") return;
  await update(ref(db, SESSION_PATH + "/state"), { status: "finished" });
}

async function resetQuiz() {
  if (!confirm("Сбросить квиз? Все ответы и результаты будут удалены.")) return;

  await set(ref(db, SESSION_PATH + "/answers"), null);
  await update(ref(db, SESSION_PATH + "/state"), {
    status: "idle",
    questionIndex: 0,
    questionStartedAt: null,
    revealStartedAt: null
  });
}

/* ---------- Автопереход ---------- */

async function autoAdvance() {
  if (!isAdmin || !quiz || !state || busy) return;

  if (status() === "question" && msLeft(state.questionStartedAt, quiz.questionTimeSec) <= 0) {
    busy = true;
    try {
      await revealAnswer();
    } finally {
      busy = false;
    }
  } else if (status() === "reveal" && msLeft(state.revealStartedAt, quiz.revealTimeSec) <= 0) {
    busy = true;
    try {
      await nextQuestion();
    } finally {
      busy = false;
    }
  }
}

/* ---------- CSV ---------- */

function exportCsv() {
  const rows = collectRows();
  if (!rows.length) return;

  const header = ["Имя", "Баллы", "Правильных", "Ответов"];
  quiz.questions.forEach((question, index) => {
    header.push("Вопрос " + (index + 1));
  });

  const lines = [header.join(";")];

  rows.forEach((row) => {
    const line = [
      row.name,
      row.score,
      row.correctCount,
      row.answeredCount
    ];

    quiz.questions.forEach((question, index) => {
      const answer = answers && answers[index] ? answers[index][row.pid] : null;
      if (!answer) {
        line.push("—");
      } else {
        const exact = answer.exact !== undefined ? answer.exact : Boolean(answer.correct);
        line.push(exact ? "верно" : answer.correct ? "частично" : "неверно");
      }
    });

    lines.push(line.join(";"));
  });

  const blob = new Blob(["\uFEFF" + lines.join("\r\n")], {
    type: "text/csv;charset=utf-8;"
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  link.href = url;
  link.download = "avalon-quiz-" + stamp + ".csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/* ---------- Вход в панель ---------- */

function openPanel() {
  isAdmin = true;
  showScreen("admin");
  render();
}

function bindGate() {
  const form = $("gateForm");
  if (!form) return;

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("gatePassword");
    const error = $("gateError");

    if (input && input.value === ADMIN_PASSWORD) {
      sessionStorage.setItem(ADMIN_FLAG, "1");
      if (error) error.hidden = true;
      openPanel();
      return;
    }

    if (error) error.hidden = false;
    if (input) {
      input.value = "";
      input.focus();
    }
  });
}

function bindControls() {
  $("startButton")?.addEventListener("click", () => startQuiz());
  $("revealButton")?.addEventListener("click", () => revealAnswer());
  $("nextButton")?.addEventListener("click", () => nextQuestion());
  $("finishButton")?.addEventListener("click", () => finishQuiz());
  $("resetButton")?.addEventListener("click", () => resetQuiz());
  $("exportButton")?.addEventListener("click", exportCsv);

  $("logoutButton")?.addEventListener("click", () => {
    sessionStorage.removeItem(ADMIN_FLAG);
    window.location.href = "./index.html";
  });
}

/* ---------- Подписки ---------- */

function listenState() {
  onValue(ref(db, SESSION_PATH + "/state"), (snapshot) => {
    state = snapshot.val() || { status: "idle" };
    render();
  });
}

function listenPlayers() {
  onValue(ref(db, SESSION_PATH + "/players"), (snapshot) => {
    players = snapshot.val() || {};
    render();
  });
}

function listenAnswers() {
  onValue(ref(db, SESSION_PATH + "/answers"), (snapshot) => {
    answers = snapshot.val() || {};
    render();
  });
}

function listenServerTime() {
  onValue(ref(db, ".info/serverTimeOffset"), (snapshot) => {
    serverOffset = snapshot.val() || 0;
  });
}

/* ---------- Запуск ---------- */

async function init() {
  bindGate();
  bindControls();

  const hasFlag = sessionStorage.getItem(ADMIN_FLAG) === "1";

  try {
    quiz = await loadQuiz();
    await ensureAuth();

    listenServerTime();
    listenState();
    listenPlayers();
    listenAnswers();

    if (hasFlag) openPanel();
    else showScreen("gate");

    tickHandle = setInterval(() => {
      render();
      autoAdvance();
    }, 1000);
  } catch (error) {
    alert("Не удалось запустить панель: " + describeError(error));
  }
}

window.addEventListener("beforeunload", () => {
  if (tickHandle) clearInterval(tickHandle);
});

init();
