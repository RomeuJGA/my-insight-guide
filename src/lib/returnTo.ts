/**
 * Voltar à página certa depois de entrar na conta.
 *
 * Quem abre um link partilhado (ex.: /eventos?evento=...) sem sessão é levado a /auth. Guardamos o
 * destino no navegador (localStorage, para funcionar também quando a confirmação do email ou o link
 * mágico abre noutro separador) e, depois de entrar, voltamos lá. O destino expira ao fim de 2 horas.
 */
const KEY = "umavatar_return_to";
const MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** Só caminhos internos do site (evita redireccionar para outro domínio). */
const isSafePath = (p: string) => p.startsWith("/") && !p.startsWith("//") && !p.startsWith("/auth");

export function rememberReturnTo(path: string) {
  if (!isSafePath(path)) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ path, at: Date.now() }));
  } catch { /* navegação privada: ignora */ }
}

/** Devolve o destino guardado (e apaga-o), ou null. */
export function takeReturnTo(): string | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    localStorage.removeItem(KEY);
    const { path, at } = JSON.parse(raw) as { path: string; at: number };
    return isSafePath(path) && Date.now() - at < MAX_AGE_MS ? path : null;
  } catch {
    return null;
  }
}
