/**
 * One JSON object per line on stdout. Field names follow OpenTelemetry's log
 * data model and semantic conventions (`event.name`, dotted attribute keys,
 * `severity_text`), so a collector or Deno Deploy's log search can filter on
 * them. Deploy adds its own timestamp and instance id to each line.
 *
 * Privacy (spec §8.2): never pass a raw room token, IP, key, or payload.
 * Room ids go through `hashRoomId`; peer ids are random per-join UUIDs.
 */
export type Severity = "INFO" | "WARN" | "ERROR";
export type LogAttrs = Record<string, string | number | boolean | undefined>;

export function formatEvent(
  name: string,
  attrs: LogAttrs = {},
  severity: Severity = "INFO",
): string {
  const clean = Object.fromEntries(
    Object.entries(attrs).filter(([, v]) => v !== undefined),
  );
  return JSON.stringify({
    "event.name": name,
    severity_text: severity,
    ...clean,
  });
}

export function logEvent(
  name: string,
  attrs?: LogAttrs,
  severity: Severity = "INFO",
): void {
  const line = formatEvent(name, attrs, severity);
  if (severity === "ERROR") console.error(line);
  else if (severity === "WARN") console.warn(line);
  else console.log(line);
}
