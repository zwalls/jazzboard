// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SpotlightInvitation } from "./SpotlightInvitation";

let visible: DocumentVisibilityState;
let covered: boolean;
const oldHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");

function wait(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

function setVisibility(next: DocumentVisibilityState) {
  visible = next;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
}

function mount() {
  const follow = vi.fn(async () => undefined);
  const decline = vi.fn();
  const error = vi.fn();
  const props = { presenterName: "Blair", presenterColor: "#555", target: "agent" as const, onFollow: follow,
    onDecline: decline, onFollowError: error };
  const view = render(<SpotlightInvitation {...props} />);
  const button = screen.getByRole("button", { name: "Decline" });
  Object.defineProperty(button, "getBoundingClientRect", {
    value: () => ({ x: 4, y: 4, width: 80, height: 32 }),
  });
  return { follow, decline, error, props, view };
}

describe("Spotlight invitation opportunities", () => {
  beforeEach(() => {
    visible = "visible";
    covered = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible);
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => covered ? document.body : screen.queryByRole("button", { name: "Decline" }),
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (oldHitTest) Object.defineProperty(document, "elementFromPoint", oldHitTest);
    else Reflect.deleteProperty(document, "elementFromPoint");
  });

  it("offers five complete actionable seconds from observation, independent of same-instance renders", () => {
    const f = mount();
    wait(2000);
    f.view.rerender(<SpotlightInvitation {...f.props} presenterName="Blair Builder" />);
    wait(3124);
    expect(f.follow).not.toHaveBeenCalled();
    wait(1);
    expect(f.follow).toHaveBeenCalledTimes(1);
    wait(5000);
    expect(f.follow).toHaveBeenCalledTimes(1);
  });

  it("does not count hidden or covered intervals", () => {
    const f = mount();
    wait(4200);
    setVisibility("hidden");
    wait(20_000);
    expect(f.follow).not.toHaveBeenCalled();
    setVisibility("visible");
    wait(4100);
    covered = true;
    wait(500);
    expect(f.follow).not.toHaveBeenCalled();
    covered = false;
    wait(4999);
    expect(f.follow).not.toHaveBeenCalled();
    wait(201);
    expect(f.follow).toHaveBeenCalledTimes(1);
  });

  it("does not auto-follow after declining, even when the user was about to run out of time", () => {
    const f = mount();
    wait(4900);
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    wait(10_000);
    expect(f.decline).toHaveBeenCalledTimes(1);
    expect(f.follow).not.toHaveBeenCalled();
  });

  it("uses one explicit join; opting out while it settles passes its exact outstanding request", () => {
    const f = mount();
    const outstanding = new Promise<undefined>(() => undefined);
    f.follow.mockReturnValueOnce(outstanding);
    fireEvent.click(screen.getByRole("button", { name: "Follow now" }));
    expect(f.follow).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(f.decline).toHaveBeenCalledWith(outstanding);
    wait(15_000);
    expect(f.follow).toHaveBeenCalledTimes(1);
  });

  it("does not carry the old timer into a recalled or different invitation", () => {
    const f = mount();
    wait(4950);
    f.view.unmount();
    const next = mount();
    wait(5100);
    expect(next.follow).not.toHaveBeenCalled();
    expect(f.follow).not.toHaveBeenCalled();
    wait(25);
    expect(next.follow).toHaveBeenCalledTimes(1);
  });
});
