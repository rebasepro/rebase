import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getIn, setIn } from "./utils";
import { deepEqual as equal } from "fast-equals";

import { FormexController, FormexResetProps } from "./types";
import { replayEdits } from "./replay-edits";

/**
 * One step of the form's undo history.
 *
 * `touched` and `boundary` are set only on the pair of entries an undoable
 * reset writes — the state it replaced and the state it produced. A reset
 * clears the touched map and bumps `version`, so a step across that pair has to
 * put both back. Ordinary edits leave both unset on purpose: undoing a
 * keystroke should not re-seed every field in the form.
 */
type FormexHistoryEntry<T> = {
    values: T;
    touched?: Record<string, boolean>;
    boundary?: boolean;
};

/**
 * How many steps {@link FormexController.undo} can go back. Every edit pushes a
 * snapshot of the whole values, so an unbounded history grew by one copy per
 * keystroke for as long as the form stayed open — 43.5 MB after 10,000
 * keystrokes inside a 500-item array — and every re-baseline re-merged all of
 * it. The oldest steps are dropped past this.
 */
export const FORMEX_MAX_UNDO_STEPS = 200;

/** The history with at most {@link FORMEX_MAX_UNDO_STEPS} steps behind its last entry. */
function capHistory<E>(history: E[]): E[] {
    const excess = history.length - (FORMEX_MAX_UNDO_STEPS + 1);
    return excess > 0 ? history.slice(excess) : history;
}

export function useCreateFormex<T = any>({
    initialValues,
    initialModifiedValues,
    initialErrors,
    initialDirty,
    initialTouched,
    validation,
    validateOnChange = false,
    validateOnInitialRender = false,
    onSubmit,
    beforeSubmit,
    onReset,
    onValuesChangeDeferred,
    onBaselineConflict,
    debugId
}: {
    /**
     * The **baseline**: what the values are stored as. Everything the form
     * calls "dirty" is a difference from this, so it has to be the stored
     * record and nothing else. To open a form already carrying an edit, pass
     * that edit as {@link initialModifiedValues} — folding it into
     * `initialValues` instead makes the baseline agree with the edit, and then
     * nothing can tell that the edit is unsaved.
     */
    initialValues: T;
    /**
     * What the form should *show* on its first render, when that is not the
     * baseline — an edit handed over from somewhere else, a draft restored
     * from a cache. Dirty is computed from the difference.
     */
    initialModifiedValues?: T;
    initialErrors?: Record<string, string>;
    /**
     * Force the starting dirty state. Only for callers that know the form
     * opens modified but cannot supply the modified values; prefer
     * {@link initialModifiedValues}, which lets it be derived.
     */
    initialDirty?: boolean;
    initialTouched?: Record<string, boolean>;
    validateOnChange?: boolean;
    validateOnInitialRender?: boolean;
    validation?: (
        values: T
    ) =>
        | Record<string, string>
        | Promise<Record<string, string>>
        | undefined
        | void;
    onValuesChangeDeferred?: (values: T, controller: FormexController<T>) => void;
    onSubmit?: (values: T, controller: FormexController<T>) => void | Promise<void>;
    /**
     * Awaited at the start of a submit, before the values are read — so
     * validation and `onSubmit` both see what it left. The record form waits
     * here for a file upload in progress, whose path lands in the values
     * only when it finishes.
     */
    beforeSubmit?: () => void | Promise<void>;
    onReset?: (controller: FormexController<T>) => void | Promise<void>;
    /**
     * The baseline moved while the form was edited, and some fields were
     * changed on both sides. Called with their dotted paths. The form keeps
     * the user's value for those (see the re-baseline below); this is the
     * chance to tell them that saving will replace someone else's change.
     */
    onBaselineConflict?: (paths: string[], controller: FormexController<T>) => void;
    debugId?: string;
}): FormexController<T> {
    // The baseline and the current values start apart when the form opens
    // already carrying an edit. Keeping them separate is what lets the dirty
    // flag be *derived* rather than asserted, and what lets the baseline be
    // replaced later without touching what the user is looking at.
    const startValues = initialModifiedValues ?? initialValues;

    const initialValuesRef = useRef<T>(initialValues);
    const valuesRef = useRef<T>(startValues);
    const debugIdRef = useRef<string | undefined>(debugId);

    const [values, setValuesInner] = useState<T>(startValues);
    const [touchedState, setTouchedState] = useState<Record<string, boolean>>(initialTouched ?? {});
    // Read by `resetForm`, which needs the map as it stands at the moment it is
    // about to clear it. Assigned during render rather than from an effect, so
    // an event handler can never read one render's worth of stale state.
    const touchedRef = useRef<Record<string, boolean>>(touchedState);
    touchedRef.current = touchedState;
    const [errors, setErrors] = useState<Record<string, string>>(initialErrors ?? {});
    const [dirty, setDirty] = useState(initialDirty ?? !equal(initialValues, startValues));
    const [submitCount, setSubmitCount] = useState(0);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isValidating, setIsValidating] = useState(false);
    const [version, setVersion] = useState(0);

    // Every callback the caller hands in is read through a ref, so the
    // controller's own functions never change identity. A caller passing
    // inline functions — `EntityForm` does — used to give the controller a new
    // identity on *every* render, and every field reading it re-rendered with
    // it. The controller now changes with its state, and only with its state.
    const onValuesChangeRef = useRef(onValuesChangeDeferred);
    onValuesChangeRef.current = onValuesChangeDeferred;
    const onBaselineConflictRef = useRef(onBaselineConflict);
    onBaselineConflictRef.current = onBaselineConflict;
    const validationRef = useRef(validation);
    validationRef.current = validation;
    const onSubmitRef = useRef(onSubmit);
    onSubmitRef.current = onSubmit;
    const beforeSubmitRef = useRef(beforeSubmit);
    beforeSubmitRef.current = beforeSubmit;
    const onResetRef = useRef(onReset);
    onResetRef.current = onReset;
    const initialTouchedRef = useRef(initialTouched);
    initialTouchedRef.current = initialTouched;
    const debounceTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    /** The values the timer above will report, while it is pending. */
    const pendingValuesRef = useRef<{ values: T } | undefined>(undefined);

    const callDebouncedOnValuesChange = useCallback((values: T) => {
        if (onValuesChangeRef.current) {
            if (debounceTimeoutRef.current) {
                clearTimeout(debounceTimeoutRef.current);
            }
            pendingValuesRef.current = { values };
            debounceTimeoutRef.current = setTimeout(() => {
                debounceTimeoutRef.current = undefined;
                pendingValuesRef.current = undefined;
                onValuesChangeRef.current?.(values, controllerRef.current);
            }, 300);
        }
    }, []);

    /** Drop the pending `onValuesChangeDeferred` call, if there is one. */
    const cancelDeferredValuesChange = useCallback(() => {
        if (debounceTimeoutRef.current) {
            clearTimeout(debounceTimeoutRef.current);
            debounceTimeoutRef.current = undefined;
        }
        pendingValuesRef.current = undefined;
    }, []);

    /**
     * Make the pending `onValuesChangeDeferred` call now, if there is one.
     *
     * A submit does this before it saves, so whatever the report writes (the
     * record form's draft backup) is written before the save and cleared by
     * it — never written back 300 ms after it. A form unmounting does it too,
     * rather than reporting from a timer that outlives it.
     */
    const flushDeferredValuesChange = useCallback(() => {
        const pending = pendingValuesRef.current;
        cancelDeferredValuesChange();
        if (pending) {
            onValuesChangeRef.current?.(pending.values, controllerRef.current);
        }
    }, [cancelDeferredValuesChange]);

    useEffect(() => flushDeferredValuesChange, [flushDeferredValuesChange]);

    // Replace state for history with refs
    const historyRef = useRef<FormexHistoryEntry<T>[]>([{ values: startValues }]);
    const historyIndexRef = useRef<number>(0);

    /**
     * Record a new state, dropping anything that had been undone past it.
     */
    const pushHistory = useCallback((entry: FormexHistoryEntry<T>) => {
        const newHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
        newHistory.push(entry);
        historyRef.current = capHistory(newHistory);
        historyIndexRef.current = historyRef.current.length - 1;
    }, []);

    useEffect(() => {
        if (validateOnInitialRender) {
            validate();
        }
    }, []);

    const setValues = useCallback((newValues: T) => {
        valuesRef.current = newValues;
        setValuesInner(newValues);
        setDirty(!equal(initialValuesRef.current, newValues));
        pushHistory({ values: newValues });
        callDebouncedOnValuesChange(newValues);
    }, [callDebouncedOnValuesChange, pushHistory]);

    const validate = useCallback(async () => {
        setIsValidating(true);
        const validationErrors = await validationRef.current?.(valuesRef.current);
        setErrors(validationErrors ?? {});
        setIsValidating(false);
        return validationErrors;
    }, []);

    const setFieldValue = useCallback(
        (key: string, value: unknown, shouldValidate?: boolean) => {
            const newValues = setIn(valuesRef.current as Record<string, unknown>, key, value) as T;
            valuesRef.current = newValues;
            setValuesInner(newValues);
            if (!equal(getIn(initialValuesRef.current as Record<string, unknown>, key), value)) {
                setDirty(true);
            } else {
                // Typed back to its stored value: the form is clean again
                // unless another field still differs. The whole comparison
                // runs only here, not on every keystroke.
                setDirty(!equal(initialValuesRef.current, newValues));
            }
            if (shouldValidate) {
                validate();
            }
            pushHistory({ values: newValues });
            callDebouncedOnValuesChange(newValues);
        },
        [validate, callDebouncedOnValuesChange, pushHistory]
    );

    const setFieldError = useCallback((key: string, error: string | undefined) => {
        setErrors((prevErrors: Record<string, string>) => {
            const newErrors = { ...prevErrors };
            if (error) {
                newErrors[key] = error;
            } else {
                delete newErrors[key];
            }
            return newErrors;
        });
    }, []);

    const setFieldTouched = useCallback(
        (key: string, touched: boolean, shouldValidate?: boolean) => {
            setTouchedState((prev: Record<string, boolean>) => ({
                ...prev,
                [key]: touched
            }));
            if (shouldValidate) {
                validate();
            }
        },
        [validate]
    );

    const handleChange = useCallback(
        (event: React.SyntheticEvent) => {
            const target = event.target as HTMLInputElement;
            let value;
            if (target.type === "checkbox") {
                value = target.checked;
            } else if (target.type === "number") {
                value = target.valueAsNumber;
            } else {
                value = target.value;
            }
            const name = target.name;
            setFieldValue(name, value, validateOnChange);
            setFieldTouched(name, true);
        },
        [setFieldValue, setFieldTouched, validateOnChange]
    );

    const handleBlur = useCallback((event: React.FocusEvent) => {
        const target = event.target as HTMLInputElement;
        const name = target.name;
        setFieldTouched(name, true);
    }, [setFieldTouched]);

    const submit = useCallback(
        async (e?: React.FormEvent<HTMLFormElement>) => {
            e?.preventDefault();
            e?.stopPropagation();
            flushDeferredValuesChange();
            setIsSubmitting(true);
            setSubmitCount((prev: number) => prev + 1);
            // A submit ends however it ends. One whose `onSubmit`, validation
            // or `beforeSubmit` threw left `isSubmitting` true, and a form that
            // disables itself while submitting stayed disabled for good.
            try {
                await beforeSubmitRef.current?.();
                const validationErrors = await validationRef.current?.(valuesRef.current);
                if (validationErrors && Object.keys(validationErrors).length > 0) {
                    setErrors(validationErrors);
                } else {
                    setErrors({});
                    await onSubmitRef.current?.(valuesRef.current, controllerRef.current);
                }
            } finally {
                setIsSubmitting(false);
                setVersion((prev: number) => prev + 1);
            }
        },
        [flushDeferredValuesChange]
    );

    const resetForm = useCallback((props?: FormexResetProps<T>) => {
        const {
            submitCount: submitCountProp,
            values: valuesProp,
            errors: errorsProp,
            touched: touchedProp,
            undoable
        } = props ?? {};
        // What the reset throws away is not reported later as the values.
        cancelDeferredValuesChange();
        const priorValues = valuesRef.current;
        const priorTouched = touchedRef.current;
        const nextValues = valuesProp ?? initialValuesRef.current;
        const nextTouched = touchedProp ?? initialTouchedRef.current ?? {};
        valuesRef.current = nextValues;
        initialValuesRef.current = nextValues;
        setValuesInner(nextValues);
        setErrors(errorsProp ?? {});
        setTouchedState(nextTouched);
        setDirty(false);
        setSubmitCount(submitCountProp ?? 0);
        setVersion((prev: number) => prev + 1);
        onResetRef.current?.(controllerRef.current);
        if (undoable) {
            // Keep what the user typed one step behind them. The entry stepped
            // back into carries the touched map as well as the values: without
            // it the values return but every field reads untouched, and a draft
            // backup — which is extracted *through* the touched map — would come
            // back empty.
            const kept = historyRef.current.slice(0, historyIndexRef.current + 1);
            kept[kept.length - 1] = { values: priorValues, touched: priorTouched };
            kept.push({ values: nextValues, touched: nextTouched, boundary: true });
            // Capped like any push; the pair just written is the newest, so it
            // is never what goes.
            historyRef.current = capHistory(kept);
            historyIndexRef.current = historyRef.current.length - 1;
        } else {
            historyRef.current = [{ values: nextValues }];
            historyIndexRef.current = 0;
        }
    }, [cancelDeferredValuesChange]);

    /**
     * The `initialValues` prop moved: the record this form edits finished
     * loading, or was replaced. That is a **re-baseline**, not a reset.
     *
     * It used to call `resetForm({ values: initialValues })`, which is a reset
     * in both of the ways that matter, and both were wrong here:
     *
     * - it fired `onReset`, which callers reasonably read as "the user
     *   discarded their changes". The admin clears the cache that seeds an
     *   in-flight edit handed over from the side panel there, so a record's own
     *   data arriving deleted the edit the form had just been opened with, and
     *   the form then re-seeded itself from the server — an expanded record
     *   silently lost whatever had been typed into it.
     * - it overwrote `values`, so anything typed while the record was still
     *   loading was thrown away without a word.
     *
     * So: move the baseline, and rebase the edit onto it. Leaving the edit
     * alone *whole* was the next bug: it kept the old value of every field the
     * user never touched, and save — which writes the difference from the live
     * record — wrote those old values back, silently reverting whatever someone
     * else had just changed. So a field the edit left alone follows the new
     * baseline, a field it changed keeps the edit, and a field both changed
     * keeps the edit and is reported through `onBaselineConflict`.
     */
    useEffect(() => {
        if (equal(initialValuesRef.current, initialValues)) return;

        const previousBaseline = initialValuesRef.current;
        const modified = !equal(previousBaseline, valuesRef.current);
        initialValuesRef.current = initialValues;

        if (modified) {
            const { values: rebased, conflicts } = replayEdits(previousBaseline, initialValues, valuesRef.current);
            valuesRef.current = rebased;
            setValuesInner(rebased);
            // Undo must not step back into a stale copy of an untouched field
            // either, so the history is rebased the same way.
            historyRef.current = historyRef.current.map((entry) => ({
                ...entry,
                values: replayEdits(previousBaseline, initialValues, entry.values).values
            }));
            setDirty(!equal(initialValues, rebased));
            if (conflicts.length > 0) {
                onBaselineConflictRef.current?.(conflicts, controllerRef.current);
            }
        } else {
            valuesRef.current = initialValues;
            setValuesInner(initialValues);
            historyRef.current = [{ values: initialValues }];
            historyIndexRef.current = 0;
            setDirty(false);
        }
        // Containers that read `values` off the controller key on `version`;
        // a re-seed changes what they are holding just as a reset does.
        setVersion((prev: number) => prev + 1);
    }, [initialValues]);

    const stepHistory = useCallback((newIndex: number) => {
        const from = historyRef.current[historyIndexRef.current];
        const entry = historyRef.current[newIndex];
        const newValues = entry.values;
        setValuesInner(newValues);
        valuesRef.current = newValues;
        historyIndexRef.current = newIndex;
        setDirty(!equal(initialValuesRef.current, newValues));
        if (entry.touched) {
            setTouchedState(entry.touched);
        }
        // Stepping across a reset. The reset told everything reading `values`
        // off the controller to re-read itself, so the way back has to say so
        // too — otherwise a cleared markdown editor stays cleared while the
        // value behind it is already back. Ordinary steps skip this.
        if (from?.boundary || entry.boundary) {
            setVersion((prev: number) => prev + 1);
        }
        callDebouncedOnValuesChange(newValues);
    }, [callDebouncedOnValuesChange]);

    const undo = useCallback(() => {
        if (historyIndexRef.current > 0) {
            stepHistory(historyIndexRef.current - 1);
        }
    }, [stepHistory]);

    const redo = useCallback(() => {
        if (historyIndexRef.current < historyRef.current.length - 1) {
            stepHistory(historyIndexRef.current + 1);
        }
    }, [stepHistory]);

    const controllerRef = useRef<FormexController<T>>({} as FormexController<T>);

    const controller = useMemo<FormexController<T>>(
        () => ({
            values,
            initialValues: initialValuesRef.current,
            handleChange,
            isSubmitting,
            setSubmitting: setIsSubmitting,
            setValues,
            setFieldValue,
            errors,
            setFieldError,
            touched: touchedState,
            setFieldTouched,
            setTouched: setTouchedState,
            dirty,
            setDirty,
            handleSubmit: submit,
            submitCount,
            setSubmitCount,
            handleBlur,
            validate,
            isValidating,
            resetForm,
            version,
            debugId: debugIdRef.current,
            undo,
            redo,
            canUndo: historyIndexRef.current > 0,
            canRedo: historyIndexRef.current < historyRef.current.length - 1
        }),
        [
            values,
            errors,
            touchedState,
            dirty,
            isSubmitting,
            submitCount,
            isValidating,
            version,
            handleChange,
            handleBlur,
            setValues,
            setFieldValue,
            setFieldTouched,
            setTouchedState,
            setFieldError,
            validate,
            submit,
            resetForm,
            undo,
            redo
        ]
    );

    useEffect(() => {
        controllerRef.current = controller;
    }, [controller]);

    return controller;
}
