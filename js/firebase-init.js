import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getDatabase } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { getAuth, signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { firebaseConfig } from "./firebase-config.js";

export const app = initializeApp(firebaseConfig);
export const db = getDatabase(app);
export const auth = getAuth(app);

let authPromise = null;

/**
 * Гарантирует анонимную авторизацию. Возвращает uid пользователя.
 */
export function ensureAuth() {
  if (authPromise) return authPromise;

  authPromise = new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      callback(value);
    };

    unsubscribe = onAuthStateChanged(
      auth,
      (user) => {
        if (user) finish(resolve, user.uid);
      },
      (error) => finish(reject, error)
    );

    signInAnonymously(auth).catch((error) => finish(reject, error));
  });

  // Если вход не удался, при следующем вызове пробуем снова, а не
  // возвращаем закэшированную ошибку.
  authPromise = authPromise.catch((error) => {
    authPromise = null;
    throw error;
  });

  return authPromise;
}

/**
 * Переводит коды ошибок Firebase в понятные подсказки для пользователя.
 */
export function describeError(error) {
  const code = error && error.code ? String(error.code) : "";
  const message = error && error.message ? String(error.message) : "Неизвестная ошибка";

  if (code.includes("configuration-not-found")) {
    return "Firebase: в проекте не включён анонимный вход. Откройте Firebase Console → Authentication → Sign-in method → добавьте провайдер «Анонимный» и включите его, затем обновите страницу.";
  }
  if (code.includes("operation-not-allowed")) {
    return "Firebase: анонимный вход отключён. Включите провайдер «Анонимный» в Firebase Console → Authentication → Sign-in method.";
  }
  if (code.includes("unauthorized-domain")) {
    return "Firebase: домен сайта не разрешён. Добавьте его в Firebase Console → Authentication → Settings → Authorized domains.";
  }
  if (
    code.includes("api-key-not-valid") ||
    code.includes("invalid-api-key") ||
    code.includes("api-key-expired")
  ) {
    return "Firebase: неверный или ограниченный API-ключ. Проверьте firebaseConfig и ограничения ключа в Google Cloud Console.";
  }
  if (code.includes("permission-denied") || /permission/i.test(message)) {
    return "Firebase не разрешает доступ к базе данных. Проверьте, что включена анонимная авторизация и опубликованы правила database.rules.json.";
  }
  return message;
}

/**
 * Приводит quiz.json к единому виду: плоский список вопросов, где у каждого
 * уже есть итоговые points / multi / penalty и подпись блока.
 *
 * Поддерживаются два формата:
 *   1) { blocks: [{ title, points, multi, questions: [...] }] }
 *   2) { questions: [...] } — старый плоский формат.
 * В обоих случаях вопрос может переопределить points / multi / penalty.
 */
export function normalizeQuiz(raw) {
  const source = raw || {};
  const blocks = Array.isArray(source.blocks) && source.blocks.length ? source.blocks : null;
  const questions = [];

  const push = (question, defaults) => {
    const rawPoints = Number(question.points ?? defaults.points ?? 1);
    const points = Number.isFinite(rawPoints) && rawPoints > 0 ? rawPoints : 1;

    questions.push({
      ...question,
      points,
      multi: Boolean(question.multi ?? defaults.multi ?? false),
      penalty: question.penalty ?? defaults.penalty ?? false,
      blockTitle: defaults.blockTitle || "",
      blockIndex: defaults.blockIndex ?? null
    });
  };

  if (blocks) {
    blocks.forEach((block, blockIndex) => {
      (block.questions || []).forEach((question) => {
        push(question, {
          points: block.points,
          multi: block.multi,
          penalty: block.penalty,
          blockTitle: block.title || "",
          blockIndex
        });
      });
    });
  } else {
    (source.questions || []).forEach((question) => push(question, {}));
  }

  return { ...source, blocks: blocks || null, questions };
}

/**
 * Читает quiz.json из корня проекта и нормализует его.
 */
export async function loadQuiz() {
  const response = await fetch("./quiz.json", { cache: "no-store" });
  if (!response.ok) {
    throw new Error("Не удалось загрузить quiz.json (HTTP " + response.status + ")");
  }
  return normalizeQuiz(await response.json());
}

const AMP = "\u0026";

/**
 * Безопасное экранирование строки для вставки в HTML.
 */
export function escapeHtml(value) {
  return String(value)
    .replaceAll(AMP, AMP + "amp;")
    .replaceAll("\u003C", AMP + "lt;")
    .replaceAll("\u003E", AMP + "gt;")
    .replaceAll('"', AMP + "quot;")
    .replaceAll("'", AMP + "#039;");
}
