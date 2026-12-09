import { afterEach, describe, expect, it, vi } from "vitest";
import { createGate, createLoop } from "../../mac/app/loop.js";

afterEach(() => vi.useRealTimers());

describe("createLoop", () => {
  it("nespustí sa sám; start volá hneď a potom po delay()", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const l = createLoop({ fn, delay: () => 100 });
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();
    l.start();
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(350);
    expect(fn).toHaveBeenCalledTimes(4);
  });
  it("stop zastaví všetko, aj už naplánovaný tik", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const l = createLoop({ fn, delay: () => 100 });
    l.start();
    l.stop();
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it("start po stope znova volá hneď; dvojitý start nezdvojí tikanie", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const l = createLoop({ fn, delay: () => 100 });
    l.start();
    l.stop();
    l.start();
    l.start();
    expect(fn).toHaveBeenCalledTimes(2); // 1. štart + 2. štart; tretí je no-op
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(3);
  });
  it("delay sa číta znova pri každom plánovaní", () => {
    vi.useFakeTimers();
    let d = 1000;
    const fn = vi.fn();
    const l = createLoop({ fn, delay: () => d });
    l.start();
    d = 10;
    vi.advanceTimersByTime(1000); // starý plán (1000) ešte dobehne
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(100);
    expect(fn.mock.calls.length).toBeGreaterThanOrEqual(11);
  });
  it("poke zavolá hneď a preplánuje s novým delay", () => {
    vi.useFakeTimers();
    let d = 10_000;
    const fn = vi.fn();
    const l = createLoop({ fn, delay: () => d });
    l.start();
    d = 2000;
    l.poke();
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(2000);
    expect(fn).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(8000); // do t=10 s: starý 10 s časovač nesmie zostať naplánovaný popri novom
    expect(fn).toHaveBeenCalledTimes(7);
  });
  it("poke v zastavenom stave nespustí nič", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const l = createLoop({ fn, delay: () => 100 });
    l.poke();
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();
  });
  it("výnimka vo fn slučku nezabije", () => {
    vi.useFakeTimers();
    const fn = vi.fn(() => {
      throw new Error("x");
    });
    const onError = vi.fn();
    const l = createLoop({ fn, delay: () => 100, onError });
    l.start();
    vi.advanceTimersByTime(250);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(3);
  });
});

describe("createGate — beží len keď neplatí žiadny dôvod na pauzu", () => {
  it("lock → stop, unlock → start", () => {
    const stop = vi.fn();
    const start = vi.fn();
    const g = createGate({ stop, start });
    g.set("lock", true);
    expect(stop).toHaveBeenCalledTimes(1);
    g.set("lock", false);
    expect(start).toHaveBeenCalledTimes(1);
  });
  it("suspend + resume počas zamknutia: stále stojí, kým sa neodomkne", () => {
    const stop = vi.fn();
    const start = vi.fn();
    const g = createGate({ stop, start });
    g.set("lock", true);
    g.set("suspend", true);
    g.set("suspend", false); // Mac sa prebudil na zamknutú obrazovku
    expect(start).not.toHaveBeenCalled();
    g.set("lock", false);
    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });
  it("opakovaná tá istá udalosť je no-op", () => {
    const stop = vi.fn();
    const start = vi.fn();
    const g = createGate({ stop, start });
    g.set("lock", true);
    g.set("lock", true);
    g.set("lock", false);
    g.set("lock", false);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });
  it("odomknutie bez predchádzajúceho zamknutia nespustí nič", () => {
    const start = vi.fn();
    createGate({ stop: vi.fn(), start }).set("lock", false);
    expect(start).not.toHaveBeenCalled();
  });
});
