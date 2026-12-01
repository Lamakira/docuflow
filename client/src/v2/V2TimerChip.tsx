import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useTimeTracker } from "@/contexts/TimeTrackerContext";
import { PlayIcon, PauseIcon, StopIcon } from "./icons";
import { timerChipCommands } from "./chrome";
import { formatElapsedClock, timerChipModel } from "./presentation";
import { useStartTimer } from "./V2StartTimer";
import { notify } from "./notify";
import { isTimerProject, projectTasksHref, timerProjectOptions } from "./time";
import { V2ProjectPicker } from "./V2ProjectPicker";
import { V2FilterSelect, V2_SELECT_NONE } from "./V2Select";

export function V2TimerChip({
  variant = "chip",
  workspaceLabel = null,
}: {
  variant?: "chip" | "strip";
  workspaceLabel?: string | null;
}) {
  const {
    activeEntry,
    taskTodayDuration,
    isRunning,
    isPaused,
    hasActiveEntry,
    projects,
    tasks,
    selectedProjectId,
    setSelectedProjectId,
    selectedTaskId,
    setSelectedTaskId,
    requiresTaskForStart,
    taskStartBlockedReason,
    timers,
    handlePause,
    handleResume,
    handleStop,
    handlePauseTimer,
    handleResumeTimer,
    handleStopTimer,
    handleStopAll,
  } = useTimeTracker();
  // Start asks add or switch first (ADR-0031); it answers true only once the server took the Timer.
  const { start: handleStart, dialog: startDialog } = useStartTimer();
  const [timersOpen, setTimersOpen] = useState(false);
  const [startOpen, setStartOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<"project" | "task" | "loading" | null>(null);
  const startPanel = useRef<HTMLDivElement | null>(null);

  const project = projects.find((item) => item.id === activeEntry?.crmProjectId);
  const projectName = project?.project?.name || null;
  const clientName = project?.client?.name || null;
  const projectLabel =
    clientName && projectName ? `${clientName} · ${projectName}` : projectName;
  const task = tasks.find((item) => item.id === activeEntry?.taskId);
  const model = timerChipModel({
    isRunning,
    isPaused,
    hasActiveEntry,
    displayDuration: taskTodayDuration,
    projectLabel,
    taskLabel: task?.name ?? null,
    workspaceLabel,
  });
  const commands = timerChipCommands(model.appearance);
  const runningOn = task?.name ?? projectLabel;
  const mainLabel = timerLabel(commands.primary, runningOn);

  // A Project kept from a Timer stopped elsewhere may be a sale, or gone: it counts as none.
  const kept = projects.find((item) => item.id === selectedProjectId);
  const chosenProjectId = kept && isTimerProject(kept) ? selectedProjectId : "";
  const openTasks = tasks.filter((item) => item.status !== "archived");

  function fieldTrigger(field: "project" | "task") {
    return startPanel.current?.querySelector<HTMLElement>(`[data-field="${field}"] button`) ?? null;
  }

  function closeStart(open: boolean) {
    setStartOpen(open);
    if (!open) setProblem(null);
  }

  async function onStart() {
    if (starting) return;
    if (!chosenProjectId) {
      setProblem("project");
      fieldTrigger("project")?.focus();
      return;
    }
    if (requiresTaskForStart) {
      if (taskStartBlockedReason === "loading") {
        setProblem("loading");
        return;
      }
      if (taskStartBlockedReason === "no_tasks") return;
      if (taskStartBlockedReason === "no_task_selected") {
        setProblem("task");
        fieldTrigger("task")?.focus();
        return;
      }
    }
    setProblem(null);
    setStarting(true);
    try {
      if (await handleStart()) {
        setStartOpen(false);
        notify.success("Timer started");
      }
    } finally {
      setStarting(false);
    }
  }

  async function onPrimary() {
    if (commands.primary === "pause") {
      if (await handlePause()) notify.success("Timer paused");
      return;
    }
    if (commands.primary === "resume") {
      if (await handleResume()) notify.success("Timer resumed");
      return;
    }
  }

  async function onStop() {
    if (await handleStop()) notify.success("Timer stopped");
  }

  const extraTimers = timers.length - 1;
  const projectNamesOf = (crmProjectId: string, serverName?: string | null) => {
    const row = projects.find((item) => item.id === crmProjectId);
    return { projectName: serverName || row?.project?.name || "Project", clientName: row?.client?.name || null };
  };

  const strip = variant === "strip";
  const idleChip = !strip && model.appearance === "idle";
  if (strip && model.appearance === "idle") return null;

  const mainButton = (
      <button
        type="button"
        className="df-chip-main"
        onClick={idleChip ? undefined : onPrimary}
        aria-label={mainLabel}
        {...(idleChip ? { "aria-haspopup": "dialog" as const } : {})}
      >
        <span
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: model.holdsAmber ? "var(--df-amber)" : "var(--df-placeholder)",
            flex: "none",
          }}
        />
        <span className="df-chip-text" style={{ minWidth: 0, flex: strip ? 1 : undefined }}>
          <span
            className={model.appearance === "running" ? undefined : "df-nav"}
            style={{
              fontWeight: 500,
              fontSize: strip ? 12 : "var(--df-text-2)",
              color: model.appearance === "running" ? "var(--df-case-ink)" : "var(--df-archive-slate)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              maxWidth: strip ? "none" : 180,
            }}
          >
            {model.title}
          </span>
          {model.appearance === "running" && model.subtitle ? (
            <span
              className="df-mono"
              style={{ fontSize: "var(--df-text-1)", color: "var(--df-archive-slate)" }}
            >
              {model.subtitle}
            </span>
          ) : null}
        </span>
        <span
          className="df-mono"
          style={{
            fontWeight: 700,
            fontSize: strip ? 15 : 14,
            minWidth: 74,
            textAlign: "right",
            color: model.appearance === "running" ? "var(--df-case-ink)" : "var(--df-archive-slate)",
          }}
        >
          {model.clock}
        </span>
        {model.appearance === "running" ? (
          <>
            {strip ? null : <span style={{ width: 1, height: 20, background: "var(--df-amber)", opacity: 0.4 }} />}
            <PauseIcon />
          </>
        ) : model.appearance === "paused" ? (
          <PlayIcon />
        ) : null}
      </button>
  );

  return (
    <div
      className={strip ? "df-timer-strip" : "df-chip"}
      data-appearance={model.appearance}
      data-testid={strip ? "v2-timer-strip" : "v2-timer-chip"}
      data-amber={model.holdsAmber ? "true" : "false"}
    >
      {idleChip ? (
        <Popover open={startOpen} onOpenChange={closeStart}>
          <PopoverTrigger asChild>{mainButton}</PopoverTrigger>
          <PopoverContent
            ref={startPanel}
            align="end"
            className="df-v2 df-timer-start"
            data-testid="v2-timer-start-panel"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              fieldTrigger("project")?.focus();
            }}
          >
            <h2 className="df-card-title df-timer-start-title">Start a Timer</h2>
            <div className="df-timer-start-field" data-field="project">
              <V2ProjectPicker
                variant="field"
                label="Project"
                ariaLabel="Project"
                value={chosenProjectId}
                options={timerProjectOptions(projects)}
                onChange={(next) => {
                  setSelectedProjectId(next);
                  setSelectedTaskId("");
                  setProblem(null);
                }}
                describedBy={problem === "project" ? "df-timer-start-project-error" : undefined}
              />
              {problem === "project" ? (
                <p id="df-timer-start-project-error" className="df-note df-timer-start-error" role="alert">
                  Choose a Project.
                </p>
              ) : null}
            </div>
            {requiresTaskForStart ? (
              taskStartBlockedReason === "no_tasks" ? (
                <div className="df-timer-start-field">
                  <p className="df-note df-timer-start-error">This Project has no Task yet.</p>
                  <Link href={projectTasksHref(chosenProjectId)} onClick={() => setStartOpen(false)} className="df-timer-start-link">
                    Add a Task
                  </Link>
                </div>
              ) : (
                <div className="df-timer-start-field" data-field="task">
                  <V2FilterSelect
                    label="Task"
                    ariaLabel="Task"
                    value={selectedTaskId || V2_SELECT_NONE}
                    disabled={!chosenProjectId}
                    onChange={(next) => {
                      setSelectedTaskId(next === V2_SELECT_NONE ? "" : next);
                      setProblem(null);
                    }}
                    options={[
                      { value: V2_SELECT_NONE, label: "Choose a Task" },
                      ...openTasks.map((item) => ({ value: item.id, label: item.name })),
                    ]}
                    describedBy={problem === "task" ? "df-timer-start-task-error" : undefined}
                  />
                  {problem === "task" ? (
                    <p id="df-timer-start-task-error" className="df-note df-timer-start-error" role="alert">
                      Choose a Task.
                    </p>
                  ) : null}
                  {problem === "loading" && taskStartBlockedReason === "loading" ? (
                    <p className="df-note df-timer-start-error" role="status">
                      Loading Tasks…
                    </p>
                  ) : null}
                </div>
              )
            ) : null}
            <Button
              variant="default"
              type="button"
              data-primary="case-ink"
              className="df-btn"
              disabled={starting}
              onClick={() => void onStart()}
            >
              {starting ? "Starting…" : "Start"}
            </Button>
          </PopoverContent>
        </Popover>
      ) : (
        mainButton
      )}
      {commands.stop ? (
        <button type="button" className="df-chip-stop" onClick={onStop} aria-label={timerLabel("stop", runningOn)} data-testid="v2-timer-stop">
          <StopIcon />
        </button>
      ) : null}
      {/* After Stop, not between Pause and Stop: a click meant for the list stopped a Timer. */}
      {extraTimers > 0 ? (
        <Popover open={timersOpen} onOpenChange={setTimersOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              className="df-chip-count"
              aria-label={`Show all ${timers.length} Timers`}
              data-testid="v2-timer-count"
            >
              +{extraTimers}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="df-v2 df-timers-popover" data-testid="v2-timers-popover">
            <ul className="df-timers-list">
              {timers.map((timer) => (
                <TimerRow
                  key={timer.id}
                  timer={timer}
                  {...projectNamesOf(timer.crmProjectId, timer.projectName)}
                  onPause={async () => {
                    if (await handlePauseTimer(timer.id)) notify.success("Timer paused");
                  }}
                  onResume={async () => {
                    if (await handleResumeTimer(timer.id)) notify.success("Timer resumed");
                  }}
                  onStop={async () => {
                    if (await handleStopTimer(timer.id)) notify.success("Timer stopped");
                  }}
                />
              ))}
            </ul>
            <Button
              variant="outline"
              type="button"
              className="df-btn df-timers-stop-all"
              onClick={async () => {
                if (await handleStopAll()) {
                  setTimersOpen(false);
                  notify.success("Timers stopped");
                }
              }}
            >
              Stop all
            </Button>
          </PopoverContent>
        </Popover>
      ) : null}
      {startDialog}
    </div>
  );
}

type ChipTimer = ReturnType<typeof useTimeTracker>["timers"][number];

/** One Timer in the list: its Project, Task and clock, with its own pause or resume and stop. */
function TimerRow({
  timer,
  projectName,
  clientName,
  onPause,
  onResume,
  onStop,
}: {
  timer: ChipTimer;
  projectName: string;
  clientName: string | null;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}) {
  const running = timer.status === "running";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);
  // Read by the server with the Timer: no load of its own that could fail here.
  const taskName = timer.taskName ?? null;
  const elapsed =
    (timer.duration || 0) +
    (running && timer.lastActivityAt ? Math.max(0, Math.floor((now - new Date(timer.lastActivityAt).getTime()) / 1000)) : 0);
  return (
    <li className="df-timers-row" data-status={timer.status}>
      {/* The Project on one line and its Task under it: in one line both ended in an ellipsis. */}
      <span className="df-timers-label" title={[clientName, projectName, taskName].filter(Boolean).join(" · ")}>
        <span className="df-timers-name">{projectName}</span>
        <span className="df-timers-task">{taskName ?? clientName ?? "No Task"}</span>
      </span>
      <span className="df-mono df-timers-clock">{formatElapsedClock(elapsed)}</span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="df-timers-action"
        onClick={running ? onPause : onResume}
        aria-label={`${running ? "Pause" : "Resume"} Timer on ${taskName ?? projectName}`}
      >
        {running ? <PauseIcon /> : <PlayIcon />}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="df-timers-action"
        onClick={onStop}
        aria-label={`Stop Timer on ${taskName ?? projectName}`}
      >
        <StopIcon />
      </Button>
    </li>
  );
}

function timerLabel(command: "start" | "pause" | "resume" | "stop", on: string | null = null): string {
  if (command === "start") return "Start Timer";
  if (command === "pause") return on ? `Pause Timer on ${on}` : "Pause Timer";
  if (command === "resume") return on ? `Resume Timer on ${on}` : "Resume Timer";
  return on ? `Stop Timer on ${on}` : "Stop Timer";
}
