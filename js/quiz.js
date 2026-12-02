import { db, ensureAuth, loadQuiz, escapeHtml, describeError } from "./firebase-init.js";
import { SESSION_ID } from "./firebase-config.js";
import {
  ref,
  set,
  update,
  onValue,
  onDisconnect,
  get,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

const SESSION_PATH = "sessions/" + SESSION_ID;
const STORAGE_NAME = "avalon.playerName";
const ADMIN_PASSWORD = "не123";

const $ = (id) => document.getElementById(id);

let quiz = null;
let uid = null;
let playerName = null;
let state = null;
let answers = null;
let players = null;
let serverOffset = 0;
let renderedQuestionIndex = null;
let currentScreen = "loading";
let tickHandle = null;
let joining = false;

// Локально выбранные варианты для вопроса с мультивыбором:
// переживают перерисовки, которые приходят от Firebase.
let pendingSelection = new Set();
let pendingQuestionIndex = null;

/* ---------- Утилиты ---------- */

function showScreen(name) {
  if (currentScreen === name) return;
  currentScreen = name;
  document.querySelectorAll(".screen").forEach((el) => {
    el.classList.toggle("is-active", el.id === "screen-" + name);
  });
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function showError(message) {
  const text = $("errorText");
  if (text) text.textContent = message;
  showScreen("error");
}

function serverNow() {
  return Date.now() + serverOffset;
}

function msLeft(startedAt, seconds) {
  if (!startedAt) return seconds * 1000;
  return Math.max(0, startedAt + seconds * 1000 - serverNow());
}

function formatLeft(ms) {
  return Math.ceil(ms / 1000);
}

/* ---------- Баллы и правильные варианты ---------- */

function correctIds(question) {
  const value = question.correct;
  if (Array.isArray(value)) return value.map(String);
  if (value === undefined || value === null) return [];
  return [String(value)];
}

function questionPoints(question) {
  const points = Number(question.points);
  return Number.isFinite(points) && points > 0 ? points : 1;
}

function maxPointsFor(question) {
  return questionPoints(question) * Math.max(1, correctIds(question).length);
}

/**
 * Баллы за выбор игрока: по question.points за каждый верный вариант,
 * минус столько же за каждый лишний (если не отключено через penalty: false).
 */
function scoreForSelection(question, selected) {
  const correct = correctIds(question);
  const perOption = questionPoints(question);
  const hit = selected.filter((id) => correct.includes(id)).length;
  const miss = selected.length - hit;
  const penalty = question.penalty === false ? 0 : miss * perOption;
  return Math.max(0, hit * perOption - penalty);
}

function pointsLabel(value) {
  const n = Math.abs(Number(value) || 0);
  const tail = n % 100;
  const last = n % 10;
  if (tail > 10 && tail < 20) return value + " баллов";
  if (last === 1) return value + " балл";
  if (last >= 2 && last <= 4) return value + " балла";
  return value + " баллов";
}

function totalScore() {
  if (!answers) return 0;
  return Object.values(answers).reduce((sum, perPlayer) => {
    const mine = perPlayer && perPlayer[uid];
    return sum + (mine && mine.points ? mine.points : 0);
  }, 0);
}

function myAnswersCount() {
  if (!answers) return 0;
  return Object.values(answers).filter((perPlayer) => perPlayer && perPlayer[uid]).length;
}

/* ---------- Таймеры ---------- */

function setTimer(prefix, leftMs, totalMs) {
  const timer = $(prefix + "Timer");
  const bar = $(prefix + "TimerBar");
  if (!timer || !bar) return;

  const seconds = formatLeft(leftMs);
  const valueEl = timer.querySelector(".timer-value");
  if (valueEl) valueEl.textContent = String(seconds);

  const ratio = totalMs > 0 ? Math.max(0, Math.min(1, leftMs / totalMs)) : 0;
  bar.style.width = (ratio * 100).toFixed(2) + "%";

  const low = leftMs <= 5000;
  timer.classList.toggle("is-low", low);
  bar.classList.toggle("is-low", low);
}

function tick() {
  if (!quiz || !state) return;

  if (currentScreen === "question") {
    const total = quiz.questionTimeSec * 1000;
    const left = msLeft(state.questionStartedAt, quiz.questionTimeSec);
    setTimer("question", left, total);

    if (left <= 0 && !myAnswerFor(state.questionIndex)) {
      disableOptions();
      const multiButton = $("submitMultiButton");
      if (multiButton) multiButton.disabled = true;
      const note = $("answerNote");
      if (note) {
        note.hidden = false;
        note.textContent = "Время вышло. Ждём остальных…";
      }
    }
  }

  if (currentScreen === "reveal") {
    const total = quiz.revealTimeSec * 1000;
    const left = msLeft(state.revealStartedAt, quiz.revealTimeSec);
    setTimer("reveal", left, total);
  }
}

/* ---------- Вход ---------- */

function fillPlayerOptions() {
  const select = $("playerSelect");
  if (!select) return;

  const options = quiz.players.map(
    (name) => '<option value="' + escapeHtml(name) + '">' + escapeHtml(name) + "</option>"
  );
  options.push('<option value="__custom">Другое (ввести имя)</option>');
  select.innerHTML = '<option value="">— выберите имя —</option>' + options.join("");
}

function normalizeName(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim();
}

function validateName(name) {
  if (name.length < 2 || name.length > 24) {
    return "Имя должно быть от 2 до 24 символов.";
  }
  if (!/^[A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё\s-]{1,23}$/.test(name)) {
    return "В имени допустимы только буквы, пробел и дефис.";
  }
  return null;
}

async function isNameTaken(name) {
  const snapshot = await get(ref(db, SESSION_PATH + "/players"));
  const all = snapshot.val() || {};
  const lower = name.toLowerCase();

  return Object.entries(all).some(([pid, player]) => {
    if (pid === uid || !player) return false;
    if (player.online === false) return false;
    return String(player.name || "").toLowerCase() === lower;
  });
}

async function joinQuiz(name, options = {}) {
  if (joining) return;
  joining = true;

  const errorEl = $("loginError");
  if (errorEl) errorEl.hidden = true;

  try {
    const validationError = validateName(name);
    if (validationError) throw new Error(validationError);

    if (await isNameTaken(name)) {
      throw new Error("Это имя уже занято. Выберите другое или попросите тёзку добавить фамилию.");
    }

    const playerRef = ref(db, SESSION_PATH + "/players/" + uid);
    const existing = await get(playerRef);

    await update(playerRef, {
      name,
      online: true,
      lastSeen: serverTimestamp()
    });

    if (!existing.exists() || !existing.val().joinedAt) {
      await update(playerRef, { joinedAt: serverTimestamp() });
    }

    playerName = name;
    localStorage.setItem(STORAGE_NAME, name);
    setupPresence();

    render();
  } catch (error) {
    if (!options.silent) {
      if (errorEl) {
        errorEl.textContent = error.message || "Не удалось войти.";
        errorEl.hidden = false;
      }
    } else {
      localStorage.removeItem(STORAGE_NAME);
    }
  } finally {
    joining = false;
  }
}

function setupPresence() {
  if (!uid) return;

  onValue(ref(db, ".info/connected"), (snapshot) => {
    if (snapshot.val() !== true) return;

    const onlineRef = ref(db, SESSION_PATH + "/players/" + uid + "/online");
    onDisconnect(onlineRef).set(false);
    onDisconnect(ref(db, SESSION_PATH + "/players/" + uid + "/lastSeen")).set(serverTimestamp());
    set(onlineRef, true);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      update(ref(db, SESSION_PATH + "/players/" + uid), { lastSeen: serverTimestamp() }).catch(() => {});
    }
  });
}

/* ---------- Ответы ---------- */

function myAnswerFor(questionIndex) {
  if (!answers || questionIndex === null || questionIndex === undefined) return null;
  const perQuestion = answers[questionIndex];
  return perQuestion ? perQuestion[uid] || null : null;
}

function disableOptions() {
  document.querySelectorAll("#optionsList .option").forEach((button) => {
    button.disabled = true;
  });
}

function selectedOptionIds() {
  return [...document.querySelectorAll("#optionsList .option.is-selected")].map(
    (button) => button.dataset.option
  );
}

function updateMultiButton(locked) {
  const button = $("submitMultiButton");
  if (!button || button.hidden) return;
  button.disabled = Boolean(locked) || pendingSelection.size === 0;
}

function toggleOption(button) {
  if (button.disabled) return;

  const optionId = button.dataset.option;
  if (pendingSelection.has(optionId)) pendingSelection.delete(optionId);
  else pendingSelection.add(optionId);

  const selected = pendingSelection.has(optionId);
  button.classList.toggle("is-selected", selected);
  button.setAttribute("aria-pressed", selected ? "true" : "false");
  updateMultiButton();
}

/**
 * Отправляет ответ. Для одиночного вопроса передаётся id варианта,
 * для мультивыбора — массив id.
 */
async function submitAnswer(selection) {
  if (!state || state.status !== "question" || !quiz) return;

  const index = state.questionIndex;
  const question = quiz.questions[index];
  if (!question) return;
  if (myAnswerFor(index)) return;
  if (msLeft(state.questionStartedAt, quiz.questionTimeSec) <= 0) return;

  const validIds = question.options.map((option) => option.id);
  const selected = question.multi
    ? [...new Set(selection)].filter((id) => validIds.includes(id))
    : [selection].filter((id) => validIds.includes(id));
  if (!selected.length) return;

  disableOptions();
  updateMultiButton(true);

  const elapsedMs = Math.max(0, Math.min(
    quiz.questionTimeSec * 1000,
    serverNow() - (state.questionStartedAt || serverNow())
  ));

  const points = scoreForSelection(question, selected);
  const maxPoints = maxPointsFor(question);

  try {
    await set(ref(db, SESSION_PATH + "/answers/" + index + "/" + uid), {
      playerId: uid,
      name: playerName,
      questionId: question.id,
      choice: selected[0],
      choices: selected,
      correct: points > 0,
      exact: points >= maxPoints,
      points,
      maxPoints,
      timeMs: Math.round(elapsedMs),
      answeredAt: serverTimestamp()
    });

    pendingSelection.clear();
    updateMultiButton(true);
  } catch (error) {
    showError("Не удалось отправить ответ: " + (error.message || "неизвестная ошибка"));
  }
}

/* ---------- Рендер ---------- */

function render() {
  if (!quiz) return;

  if (!playerName) {
    showScreen("login");
    return;
  }

  const status = state && state.status ? state.status : "idle";

  if (status === "question") {
    renderQuestion();
  } else if (status === "reveal") {
    renderReveal();
  } else if (status === "finished") {
    renderFinished();
  } else {
    renderWaiting();
  }
}

function renderWaiting() {
  const nameEl = $("waitingName");
  if (nameEl) nameEl.textContent = playerName;

  const countEl = $("waitingPlayers");
  if (countEl) {
    const online = players
      ? Object.values(players).filter((player) => player && player.online !== false).length
      : 0;
    countEl.textContent = online > 0 ? "Сейчас на связи: " + online : "";
  }

  showScreen("waiting");
}

function renderQuestion() {
  const index = state.questionIndex || 0;
  const question = quiz.questions[index];
  if (!question) {
    renderWaiting();
    return;
  }

  if (pendingQuestionIndex !== index) {
    pendingQuestionIndex = index;
    pendingSelection.clear();
  }

  const counter = $("questionCounter");
  if (counter) counter.textContent = "Вопрос " + (index + 1) + " из " + quiz.questions.length;

  const blockEl = $("questionBlock");
  if (blockEl) {
    blockEl.textContent = question.blockTitle || "";
    blockEl.hidden = !question.blockTitle;
  }

  const pointsEl = $("questionPoints");
  if (pointsEl) {
    pointsEl.textContent = question.multi
      ? "За каждый верный вариант: +" + questionPoints(question)
      : "За верный ответ: +" + questionPoints(question);
    pointsEl.hidden = false;
  }

  const image = $("questionImage");
  if (image) {
    if (question.image) {
      image.src = question.image;
      image.alt = "Иллюстрация к вопросу";
      image.hidden = false;
    } else {
      image.hidden = true;
    }
  }

  const text = $("questionText");
  if (text) text.textContent = question.text;

  const list = $("optionsList");
  if (!list) return;

  const isNewQuestion = renderedQuestionIndex !== index;
  if (isNewQuestion) {
    renderedQuestionIndex = index;
    list.innerHTML = "";
    question.options.forEach((option) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "option";
      button.dataset.option = option.id;
      button.innerHTML =
        '<span class="option-key">' + escapeHtml(option.id) + "</span>" +
        "<span>" + escapeHtml(option.text) + "</span>";
      if (question.multi) {
        button.setAttribute("aria-pressed", "false");
        button.addEventListener("click", () => toggleOption(button));
      } else {
        button.addEventListener("click", () => submitAnswer(option.id));
      }
      list.appendChild(button);
    });
  }

  const mine = myAnswerFor(index);
  const expired = msLeft(state.questionStartedAt, quiz.questionTimeSec) <= 0;
  const multiButton = $("submitMultiButton");
  const multiHint = $("multiHint");

  if (multiHint) multiHint.hidden = !question.multi;
  if (multiButton) {
    multiButton.hidden = !question.multi;
    multiButton.textContent = mine ? "Ответ отправлен" : "Подтвердить ответ";
  }

  let chosen = [];
  if (mine) {
    if (Array.isArray(mine.choices)) chosen = mine.choices.map(String);
    else if (mine.choice) chosen = [String(mine.choice)];
  } else if (question.multi) {
    chosen = [...pendingSelection];
  }

  document.querySelectorAll("#optionsList .option").forEach((button) => {
    const optionId = button.dataset.option;
    const selected = chosen.includes(optionId);
    button.classList.toggle("is-selected", selected);
    if (question.multi) button.setAttribute("aria-pressed", selected ? "true" : "false");
    button.disabled = Boolean(mine) || expired;
  });

  updateMultiButton(Boolean(mine) || expired);

  const note = $("answerNote");
  if (mine) {
    if (note) {
      note.hidden = false;
      note.textContent = "Ответ принят. Ждём остальных…";
    }
  } else if (expired) {
    if (note) {
      note.hidden = false;
      note.textContent = "Время вышло. Ждём остальных…";
    }
  } else if (note) {
    note.hidden = true;
  }

  showScreen("question");
  tick();
}

function renderReveal() {
  const index = state.questionIndex || 0;
  const question = quiz.questions[index];
  if (!question) {
    renderWaiting();
    return;
  }

  const counter = $("revealCounter");
  if (counter) counter.textContent = "Вопрос " + (index + 1) + " из " + quiz.questions.length;

  const blockEl = $("revealBlock");
  if (blockEl) {
    blockEl.textContent = question.blockTitle || "";
    blockEl.hidden = !question.blockTitle;
  }

  const pointsPill = $("revealPointsPill");
  if (pointsPill) {
    pointsPill.textContent = "Максимум за вопрос: " + maxPointsFor(question);
    pointsPill.hidden = false;
  }

  const mine = myAnswerFor(index);
  const verdict = $("revealVerdict");
  if (verdict) {
    if (!mine) {
      verdict.className = "verdict is-missed";
      verdict.textContent = "Вы не ответили";
    } else if (mine.exact !== undefined ? mine.exact : mine.correct) {
      verdict.className = "verdict is-correct";
      verdict.textContent = "Верно!";
    } else if (mine.correct) {
      verdict.className = "verdict is-partial";
      verdict.textContent = "Частично верно";
    } else {
      verdict.className = "verdict is-wrong";
      verdict.textContent = "Неверно";
    }
  }

  const questionEl = $("revealQuestion");
  if (questionEl) questionEl.textContent = question.text;

  const ids = correctIds(question);
  const correctTexts = ids.map((id) => {
    const option = question.options.find((item) => String(item.id) === id);
    return option ? option.text : id;
  });
  const correctEl = $("revealCorrect");
  if (correctEl) {
    if (correctTexts.length > 1) {
      correctEl.textContent = "Правильные ответы: " + correctTexts.join("; ");
    } else {
      correctEl.textContent = "Правильный ответ: " + (correctTexts[0] || ids.join(", "));
    }
  }

  const image = $("revealImage");
  if (image) {
    if (question.answerImage) {
      image.src = question.answerImage;
      image.alt = "Иллюстрация к ответу";
      image.hidden = false;
    } else {
      image.hidden = true;
    }
  }

  const explanation = $("revealExplanation");
  if (explanation) explanation.textContent = question.explanation || "";

  const points = $("revealPoints");
  if (points) {
    if (!mine) {
      points.textContent = "В этот раз без баллов — но впереди ещё вопросы.";
    } else if (mine.points > 0) {
      const max = mine.maxPoints || maxPointsFor(question);
      points.textContent = mine.points >= max
        ? "+" + pointsLabel(mine.points)
        : "+" + mine.points + " из " + max + " баллов";
    } else {
      points.textContent = "0 баллов за этот вопрос";
    }
  }

  showScreen("reveal");
  tick();
}

function renderFinished() {
  const nameEl = $("finishName");
  if (nameEl) nameEl.textContent = playerName + ", спасибо за игру!";

  const scoreEl = $("finishScore");
  if (scoreEl) scoreEl.textContent = String(totalScore());

  const details = $("finishDetails");
  if (details) {
    const answered = myAnswersCount();
    const correctCount = answers
      ? Object.values(answers).filter((perPlayer) => {
          const answer = perPlayer && perPlayer[uid];
          if (!answer) return false;
          return answer.exact !== undefined ? answer.exact : Boolean(answer.correct);
        }).length
      : 0;
    details.textContent =
      "Полностью верных ответов: " + correctCount + " из " + answered +
      " (всего вопросов — " + quiz.questions.length + ").";
  }

  showScreen("finished");
}

/* ---------- Подписки ---------- */

function listenState() {
  onValue(ref(db, SESSION_PATH + "/state"), (snapshot) => {
    state = snapshot.val() || { status: "idle" };
    if (state.status !== "question") {
      renderedQuestionIndex = null;
      pendingQuestionIndex = null;
      pendingSelection.clear();
    }
    render();
  });
}

function listenAnswers() {
  onValue(ref(db, SESSION_PATH + "/answers"), (snapshot) => {
    answers = snapshot.val() || {};
    render();
  });
}

function listenPlayers() {
  onValue(ref(db, SESSION_PATH + "/players"), (snapshot) => {
    players = snapshot.val() || {};
    if (currentScreen === "waiting") renderWaiting();
  });
}

function listenServerTime() {
  onValue(ref(db, ".info/serverTimeOffset"), (snapshot) => {
    serverOffset = snapshot.val() || 0;
  });
}

/* ---------- Служебный вход ---------- */

function openAdminModal() {
  const modal = $("adminModal");
  if (!modal) return;
  modal.hidden = false;
  const input = $("adminPassword");
  if (input) {
    input.value = "";
    input.focus();
  }
  const error = $("adminError");
  if (error) error.hidden = true;
}

function closeAdminModal() {
  const modal = $("adminModal");
  if (modal) modal.hidden = true;
}

function bindUI() {
  const select = $("playerSelect");
  const customField = $("customNameField");

  if (select && customField) {
    select.addEventListener("change", () => {
      customField.hidden = select.value !== "__custom";
      if (select.value === "__custom") {
        const input = $("customName");
        if (input) input.focus();
      }
    });
  }

  const form = $("loginForm");
  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const selected = select ? select.value : "";
      const custom = $("customName") ? $("customName").value : "";
      const name = normalizeName(selected === "__custom" ? custom : selected);
      joinQuiz(name);
    });
  }

  const change = $("changeNameButton");
  if (change) {
    change.addEventListener("click", async () => {
      if (uid) {
        try {
          await update(ref(db, SESSION_PATH + "/players/" + uid), { online: false });
        } catch (error) {
          /* не критично */
        }
      }
      playerName = null;
      localStorage.removeItem(STORAGE_NAME);
      showScreen("login");
    });
  }

  const retry = $("retryButton");
  if (retry) retry.addEventListener("click", () => window.location.reload());

  const multiSubmit = $("submitMultiButton");
  if (multiSubmit) {
    multiSubmit.addEventListener("click", () => {
      if (pendingSelection.size) submitAnswer([...pendingSelection]);
    });
  }

  const door = $("adminDoor");
  if (door) door.addEventListener("click", openAdminModal);

  const cancel = $("adminCancel");
  if (cancel) cancel.addEventListener("click", closeAdminModal);

  const adminForm = $("adminForm");
  if (adminForm) {
    adminForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = $("adminPassword");
      if (input && input.value === ADMIN_PASSWORD) {
        sessionStorage.setItem("avalon.admin", "1");
        window.location.href = "./admin.html";
        return;
      }
      const error = $("adminError");
      if (error) error.hidden = false;
      if (input) {
        input.value = "";
        input.focus();
      }
    });
  }

  const modal = $("adminModal");
  if (modal) {
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeAdminModal();
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeAdminModal();
  });
}

/* ---------- Запуск ---------- */

async function init() {
  try {
    quiz = await loadQuiz();
    fillPlayerOptions();
    uid = await ensureAuth();

    listenServerTime();
    listenState();
    listenAnswers();
    listenPlayers();
    bindUI();

    const savedName = localStorage.getItem(STORAGE_NAME);
    if (savedName) {
      await joinQuiz(savedName, { silent: true });
    }

    if (!playerName) showScreen("login");
    tickHandle = setInterval(tick, 250);
  } catch (error) {
    showError(describeError(error));
  }
}

window.addEventListener("beforeunload", () => {
  if (tickHandle) clearInterval(tickHandle);
});

init();
