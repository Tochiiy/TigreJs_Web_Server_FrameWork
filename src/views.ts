import fsp from "node:fs/promises";
import path from "node:path";

const ESCAPES: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

export type ViewEngine = (source: string, locals: Record<string, unknown>) => string;

export function tiny(source: string, locals: Record<string, unknown> = {}): string {
    return source.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key: string) => {
        const value = key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | null | undefined)?.[k], locals);
        if (value === undefined || value === null) return "";
        return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
    });
}

export function views({ settings, cache }: { settings: Map<string, unknown>; cache: Map<string, string> }) {
    return async function render(name: string, locals: Record<string, unknown> = {}): Promise<string> {
        const dir = settings.get("views");
        const engine = settings.get("view engine");

        if (typeof engine !== "function") {
            throw new Error("no view engine set — app.set('view engine', fn)");
        }

        const dirName = typeof dir === "string" ? dir : "views";
        const base = path.resolve(dirName);
        const file = path.join(base, name);
        // template names must stay inside the views directory
        if (!file.startsWith(base + path.sep)) {
            throw new Error(`view ${name} is outside ${dirName}`);
        }

        if (!cache.has(file)) {
            cache.set(file, await fsp.readFile(file, "utf8"));
        }

        return (engine as ViewEngine)(cache.get(file) ?? "", locals);
    };
}
