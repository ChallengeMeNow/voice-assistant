import { describe, expect, it } from "vitest";
import { createPauseControl } from "../../mac/app/pause.js";

function setup() {
  const log: string[] = [];
  const c = createPauseControl({
    driver: { pause: (r) => log.push(`driver.pause(${r})`), resume: (r) => log.push(`driver.resume(${r})`) },
    loops: [
      { stop: () => log.push("cursor.stop"), start: () => log.push("cursor.start") },
      { stop: () => log.push("sender.stop"), start: () => log.push("sender.start") },
    ],
    notifyRenderer: (paused) => log.push(`renderer.pauza(${paused})`),
  });
  return { c, log };
}

describe("createPauseControl (zamknutá obrazovka / uspatie)", () => {
  it("stop: pozastaví hover driver (čakajúce rozbalenie nedobehne), zastaví slučky a povie rendereru, nech zastaví animáciu", () => {
    const s = setup();
    s.c.stop();
    expect(s.log).toContain("driver.pause(power)");
    expect(s.log).toContain("renderer.pauza(true)");
    expect(s.log).toContain("cursor.stop");
    expect(s.log).toContain("sender.stop");
  });
  it("start: všetko obnoví (driver, renderer, slučky)", () => {
    const s = setup();
    s.c.stop();
    s.log.length = 0;
    s.c.start();
    expect(s.log).toContain("driver.resume(power)");
    expect(s.log).toContain("renderer.pauza(false)");
    expect(s.log).toContain("cursor.start");
    expect(s.log).toContain("sender.start");
  });
  it("start: driver sa obnoví až po tom, čo renderer dostal správu a bežia slučky kurzora (aby čakajúce rozbalenie nešlo naprázdno)", () => {
    const s = setup();
    s.c.stop();
    s.log.length = 0;
    s.c.start();
    expect(s.log.indexOf("cursor.start")).toBeLessThan(s.log.indexOf("driver.resume(power)"));
  });
  it("výnimka pri oznámení rendereru (okno už zničené) nezabráni zastaveniu slučiek", () => {
    const log: string[] = [];
    const c = createPauseControl({
      driver: { pause: () => log.push("driver.pause"), resume: () => {} },
      loops: [{ stop: () => log.push("loop.stop"), start: () => {} }],
      notifyRenderer: () => { throw new Error("Object has been destroyed"); },
    });
    expect(() => c.stop()).not.toThrow();
    expect(log).toEqual(["driver.pause", "loop.stop"]);
  });
});
