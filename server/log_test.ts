import { assertEquals } from "@std/assert";
import { formatEvent } from "./log.ts";

Deno.test("formatEvent: OTel-style keys, undefined attrs dropped", () => {
  assertEquals(
    JSON.parse(formatEvent("room.join", {
      "room.id_hash": "ab12cd34",
      "join.result": "ok",
      "room.participants": 1,
      "join.recovered": undefined,
    })),
    {
      "event.name": "room.join",
      severity_text: "INFO",
      "room.id_hash": "ab12cd34",
      "join.result": "ok",
      "room.participants": 1,
    },
  );
});
