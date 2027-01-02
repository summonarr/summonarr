"use client";

import { useCallback, useRef, useState } from "react";

// An inline confirm that takes the place of the button which opened it unmounts
// the focused element, and keyboard focus falls to <body>: a keyboard or
// screen-reader user loses their place. The confirm row takes focus itself
// (autoFocus on its safe button); when it goes away, `returnTo(key)` names where
// focus goes next and the element given `ref={refFor(key)}` takes it as soon as
// it is (re)mounted.
//
//   const focus = useFocusReturn();
//   <button ref={focus.refFor("trigger")} onClick={() => setConfirming(true)}>…
//   <button onClick={() => { focus.returnTo("trigger"); setConfirming(false); }}>Cancel
//
// `returnToIfLost` is for the end of a confirmed action whose trigger was
// disabled while it ran: focus goes back only if it is still on <body>, never
// taken from wherever the admin moved it meanwhile. `leaving` is the form that
// goes away with this answer: focus still inside it is about to be lost too.
//
// `returnTo` is followed by a state change of the component that owns the hook
// (a memoized owner whose child alone changes never re-runs its refs: focus the
// element directly there); `returnToIfLost` makes that render itself, so a key
// never waits for some later, unrelated one. refFor hands React a new callback
// each render, so the target's ref runs on that render even when it was mounted
// all along. A target that isn't a control (a heading, a count line) takes
// `tabIndex={-1}`.
export function useFocusReturn() {
  const pending = useRef<string | null>(null);
  const [, render] = useState(0);
  const returnTo = useCallback((key: string) => {
    pending.current = key;
  }, []);
  const returnToIfLost = useCallback((key: string, leaving?: HTMLElement | null) => {
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    if (active === null || active === document.body) pending.current = key;
    else if (leaving?.contains(active)) pending.current = key;
    else {
      // They moved on: a return still waiting for its button is void too.
      pending.current = null;
      return;
    }
    render((n) => n + 1);
  }, []);
  const refFor = useCallback(
    (key: string) => (el: HTMLElement | null) => {
      if (el && pending.current === key) {
        pending.current = null;
        el.focus();
      }
    },
    [],
  );
  return { returnTo, returnToIfLost, refFor };
}

/**
 * A ref for the first control of a form that takes the place of the button
 * which opened it: it takes focus as it mounts, but only when focus is on
 * <body>. Unlike autoFocus, a form that comes back by itself (a refused
 * decision reopens its row's form) never pulls focus from where the admin has
 * since moved.
 */
export function focusIfLost(el: HTMLElement | null) {
  if (!el) return;
  const active = document.activeElement;
  if (active === null || active === document.body) el.focus();
}
