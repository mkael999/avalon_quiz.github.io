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
    const unsubscribe = onAuthStateChanged(
      auth,
      (user) => {
        if (user) {
          unsubscribe();
          resolve(user.uid);
        }
      },
      (error) => {
        unsubscribe();
        reject(error);
      }
    );

    signInAnonymously(auth).catch((error) => {
      unsubscribe();
      reject(error);
    });
  });

  return authPromise;
}

/**
 * Читает quiz.json из корня проекта.
 */
export async function loadQuiz() {
  const response = await fetch("./quiz.json", { cache: "no-store" });
  if (!response.ok) {
    throw new Error("Не удалось загрузить quiz.json (HTTP " + response.status + ")");
  }
  return response.json();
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
