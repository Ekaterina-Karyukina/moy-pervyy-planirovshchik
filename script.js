(() => {
  "use strict";

  const CURRENT_SCHEMA_VERSION = 1;
  const META_KEY = "planner_meta";
  const PROJECT_KEY_PREFIX = "planner_project_";
  const LEGACY_KEY = "workPlannerData";
  const LEGACY_BACKUP_KEY = "planner_legacy_backup";
  const DEFAULT_END_DATE = "2027-08-31";
  const STORAGE_WARNING_BYTES = 3.5 * 1024 * 1024;
  const STORAGE_CRITICAL_BYTES = 4.5 * 1024 * 1024;

  const MONTHS = [
    "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
    "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"
  ];

  const STATUSES = [
    { value: "not-started", label: "Не начато" },
    { value: "in-progress", label: "В работе" },
    { value: "done", label: "Выполнено" },
    { value: "moved", label: "Перенесено" },
    { value: "cancelled", label: "Отменено" }
  ];

  const VIEW_LABELS = {
    week: ["Текущая неделя", "Задачи выбранной рабочей недели."],
    month: ["Месяц", "План и выполнение задач выбранного месяца."],
    summaries: ["Итоги", "Недельные и месячные итоги проекта."],
    dashboard: ["Дашборд", "Сводные показатели и динамика проекта."]
  };

  const state = {
    meta: null,
    currentProject: null,
    currentView: "week",
    brokenProjects: new Map(),
    formContext: null,
    confirmResolver: null,
    taskSort: new Map(),
    undoDelete: null,
    selectedWeek: isoWeekParts(localTodayKey()),
    selectedMonth: { year: new Date().getFullYear(), month: new Date().getMonth() + 1 },
    filters: { search: "", status: "all", type: "all", overdueOnly: false },
    filterTimer: null,
    pendingImport: null,
    prePrintView: null
  };

  const elements = {
    mainContent: document.querySelector("#mainContent"),
    projectSelect: document.querySelector("#projectSelect"),
    projectTools: document.querySelector("#projectTools"),
    mainNav: document.querySelector("#mainNav"),
    storageUsage: document.querySelector("#storageUsage"),
    formDialog: document.querySelector("#formDialog"),
    entityForm: document.querySelector("#entityForm"),
    formDialogTitle: document.querySelector("#formDialogTitle"),
    formDialogEyebrow: document.querySelector("#formDialogEyebrow"),
    formFields: document.querySelector("#formFields"),
    formSubmit: document.querySelector("#formSubmit"),
    confirmDialog: document.querySelector("#confirmDialog"),
    confirmTitle: document.querySelector("#confirmTitle"),
    confirmText: document.querySelector("#confirmText"),
    toastRegion: document.querySelector("#toastRegion"),
    importFileInput: document.querySelector("#importFileInput")
  };

  class PlannerStorageError extends Error {
    constructor(message, cause = null) {
      super(message);
      this.name = "PlannerStorageError";
      this.cause = cause;
    }
  }

  function uid() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function localTodayKey() {
    const date = new Date();
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function deepClone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function escapeHtml(value = "") {
    return String(value).replace(/[&<>"']/g, character => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[character]);
  }

  function isSafeId(value) {
    return typeof value === "string" && /^[A-Za-z0-9_-]{6,128}$/.test(value);
  }

  function normalizeText(value) {
    return String(value ?? "").trim();
  }

  function safeJsonParse(raw, label) {
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new PlannerStorageError(`Повреждены данные: ${label}.`, error);
    }
  }

  function defaultMeta() {
    return {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      projectIds: [],
      settings: {},
      lastOpenedProjectId: null,
      lastOpenedView: "week"
    };
  }

  function createProject(input) {
    const timestamp = nowIso();
    return {
      id: uid(),
      name: normalizeText(input.name),
      description: normalizeText(input.description),
      planningYear: Number(input.planningYear),
      targetEndDate: input.targetEndDate || DEFAULT_END_DATE,
      blocks: [],
      weeklySummaries: [],
      monthlySummaries: [],
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }

  function createBlock(input, sortOrder) {
    const timestamp = nowIso();
    return {
      id: uid(),
      name: normalizeText(input.name),
      description: normalizeText(input.description),
      sortOrder,
      goals: [],
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }

  function createGoal(input, blockId) {
    const timestamp = nowIso();
    return {
      id: uid(),
      blockId,
      title: normalizeText(input.title),
      description: normalizeText(input.description),
      status: input.status || "not-started",
      manualProgressEnabled: Boolean(input.manualProgressEnabled),
      manualProgress: input.manualProgressEnabled ? Number(input.manualProgress) : null,
      monthlyAllocations: [],
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }

  function createAllocation(input, goalId) {
    const timestamp = nowIso();
    return {
      id: uid(),
      goalId,
      year: Number(input.year),
      month: Number(input.month),
      plannedWeight: Number(input.plannedWeight),
      title: normalizeText(input.title),
      description: normalizeText(input.description),
      tasks: [],
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }

  function parseDate(value) {
    const [year, month, day] = String(value || "").split("-").map(Number);
    if (!year || !month || !day) return null;
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
  }

  function isoWeekParts(value) {
    const source = value instanceof Date ? value : parseDate(value);
    if (!source) return null;
    const date = new Date(Date.UTC(source.getUTCFullYear(), source.getUTCMonth(), source.getUTCDate()));
    const day = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - day);
    const isoWeekYear = date.getUTCFullYear();
    const yearStart = new Date(Date.UTC(isoWeekYear, 0, 1));
    const isoWeek = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
    return { isoWeekYear, isoWeek };
  }

  function isoWeekStart(isoWeekYear, isoWeek) {
    const jan4 = new Date(Date.UTC(Number(isoWeekYear), 0, 4));
    const jan4Day = jan4.getUTCDay() || 7;
    const monday = new Date(jan4);
    monday.setUTCDate(jan4.getUTCDate() - jan4Day + 1 + (Number(isoWeek) - 1) * 7);
    return monday;
  }

  function isWorkingDate(value) {
    const date = parseDate(value);
    return Boolean(date && date.getUTCDay() >= 1 && date.getUTCDay() <= 5);
  }

  function nextWorkingDate(from = new Date()) {
    const date = new Date(Date.UTC(from.getFullYear(), from.getMonth(), from.getDate()));
    while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString().slice(0, 10);
  }

  function firstWorkingDateOfMonth(year, month) {
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, 1));
    while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString().slice(0, 10);
  }

  function weekIntersectsMonth(year, month, isoWeekYear, isoWeek) {
    const monday = isoWeekStart(isoWeekYear, isoWeek);
    for (let offset = 0; offset < 5; offset += 1) {
      const date = new Date(monday);
      date.setUTCDate(monday.getUTCDate() + offset);
      if (date.getUTCFullYear() === Number(year) && date.getUTCMonth() + 1 === Number(month)) return true;
    }
    return false;
  }

  function normalizeUrl(value) {
    const raw = normalizeText(value);
    if (!raw) return "";
    const candidate = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
    try {
      const parsed = new URL(candidate);
      return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : null;
    } catch (_) {
      return null;
    }
  }

  function applyProgressStatus(status, progress, previousStatus = "not-started", previousProgress = 0) {
    let nextStatus = status;
    let nextProgress = Math.max(0, Math.min(100, Number(progress) || 0));
    if (["moved", "cancelled"].includes(nextStatus)) return { status: nextStatus, progress: nextProgress };
    if (nextProgress === 100) return { status: "done", progress: 100 };
    if (nextStatus === "done") {
      if (previousStatus === "done" && Number(previousProgress) === 100 && nextProgress < 100) return { status: "in-progress", progress: nextProgress };
      return { status: "done", progress: 100 };
    }
    if (nextStatus === "not-started") {
      if (previousStatus === "not-started" && nextProgress > 0) return { status: "in-progress", progress: nextProgress };
      return { status: "not-started", progress: 0 };
    }
    nextStatus = "in-progress";
    return { status: nextStatus, progress: nextProgress };
  }

  function createTask(input, context, parentTaskId = null) {
    const timestamp = nowIso();
    const schedule = taskScheduleFromInput(input);
    const synced = applyProgressStatus(input.status || "not-started", input.progress || 0);
    return {
      id: uid(),
      projectId: context.projectId,
      blockId: context.blockId,
      goalId: context.goalId,
      monthlyAllocationId: context.monthlyAllocationId,
      parentTaskId,
      title: normalizeText(input.title),
      description: normalizeText(input.description),
      ...schedule,
      status: synced.status,
      progress: synced.progress,
      manualProgressEnabled: Boolean(input.manualProgressEnabled),
      manualProgress: input.manualProgressEnabled ? Number(input.manualProgress) : null,
      url: normalizeUrl(input.url) || "",
      isExtra: parentTaskId ? Boolean(input.isExtra) : Boolean(input.isExtra),
      nonCompletionReason: normalizeText(input.nonCompletionReason),
      comments: [],
      sortOrder: Number(input.sortOrder || 0),
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }

  function createComment(input) {
    return {
      id: uid(),
      text: normalizeText(input.text),
      visibility: input.visibility === "internal" ? "internal" : "public",
      excludedFromReport: false,
      createdAt: nowIso()
    };
  }

  function taskScheduleFromInput(input) {
    if (input.scheduleType === "date") {
      const date = parseDate(input.dueDate);
      const iso = isoWeekParts(date);
      return {
        scheduleType: "date",
        dueDate: input.dueDate,
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        isoWeekYear: iso.isoWeekYear,
        isoWeek: iso.isoWeek
      };
    }
    return {
      scheduleType: "week",
      dueDate: null,
      year: Number(input.year),
      month: Number(input.month),
      isoWeekYear: Number(input.isoWeekYear),
      isoWeek: Number(input.isoWeek)
    };
  }

  function activeSubtasks(task, allTasks) {
    return allTasks.filter(item => item.parentTaskId === task.id && item.status !== "cancelled");
  }

  function automaticTaskProgress(task, allTasks) {
    const children = activeSubtasks(task, allTasks);
    if (!children.length) return Number(task.progress || 0);
    return children.reduce((sum, child) => sum + finalTaskProgress(child, allTasks), 0) / children.length;
  }

  function finalTaskProgress(task, allTasks) {
    return task.manualProgressEnabled ? Number(task.manualProgress || 0) : automaticTaskProgress(task, allTasks);
  }

  function periodProgress(tasks) {
    const parents = tasks.filter(task => !task.parentTaskId && task.status !== "cancelled");
    const planned = parents.filter(task => !task.isExtra);
    const average = list => list.length ? list.reduce((sum, task) => sum + finalTaskProgress(task, tasks), 0) / list.length : 0;
    return { planned: average(planned), actual: average(parents), plannedCount: planned.length, actualCount: parents.length };
  }

  function allocationProgress(allocation) {
    return periodProgress(allocation.tasks || []);
  }

  function goalProgress(goal) {
    const automatic = goal.monthlyAllocations.reduce((sum, allocation) => {
      return sum + allocationProgress(allocation).planned * Number(allocation.plannedWeight || 0) / 100;
    }, 0);
    const totalWeight = goal.monthlyAllocations.reduce((sum, allocation) => sum + Number(allocation.plannedWeight || 0), 0);
    return {
      automatic,
      final: goal.manualProgressEnabled ? Number(goal.manualProgress || 0) : automatic,
      completeDistribution: totalWeight === 100,
      totalWeight
    };
  }

  function blockProgress(block) {
    const active = block.goals.filter(goal => goal.status !== "cancelled");
    return active.length ? active.reduce((sum, goal) => sum + goalProgress(goal).final, 0) / active.length : 0;
  }

  function projectProgress(project) {
    const goals = project.blocks.flatMap(block => block.goals).filter(goal => goal.status !== "cancelled");
    return goals.length ? goals.reduce((sum, goal) => sum + goalProgress(goal).final, 0) / goals.length : 0;
  }

  function isTaskOverdue(task, todayValue = localTodayKey()) {
    if (["done", "cancelled"].includes(task.status)) return false;
    const today = parseDate(todayValue);
    if (task.scheduleType === "date") return parseDate(task.dueDate) < today;
    const friday = isoWeekStart(task.isoWeekYear, task.isoWeek);
    friday.setUTCDate(friday.getUTCDate() + 4);
    return friday < today;
  }

  function weekDates(isoWeekYear, isoWeek) {
    const monday = isoWeekStart(isoWeekYear, isoWeek);
    return Array.from({ length: 5 }, (_, index) => {
      const date = new Date(monday);
      date.setUTCDate(monday.getUTCDate() + index);
      return date;
    });
  }

  function shiftWeek(isoWeekYear, isoWeek, offset) {
    const monday = isoWeekStart(isoWeekYear, isoWeek);
    monday.setUTCDate(monday.getUTCDate() + offset * 7);
    return isoWeekParts(monday);
  }

  function dateKey(date) {
    return date.toISOString().slice(0, 10);
  }

  function visibilitySettings() {
    const saved = state.meta?.settings?.visibility || {};
    return {
      descriptions: saved.descriptions !== false,
      history: saved.history !== false,
      links: saved.links !== false,
      cancelled: saved.cancelled !== false,
      internalComments: saved.internalComments !== false
    };
  }

  function projectTaskEntries(project) {
    const entries = [];
    project.blocks.forEach(block => block.goals.forEach(goal => goal.monthlyAllocations.forEach(allocation => {
      allocation.tasks.forEach(task => entries.push({ project, block, goal, allocation, task }));
    })));
    return entries;
  }

  function taskMatchesMonth(task, year, month) {
    return Number(task.year) === Number(year) && Number(task.month) === Number(month);
  }

  function taskMatchesSearch(entry, query) {
    if (!query) return true;
    const haystack = [
      entry.task.title, entry.task.description, entry.task.nonCompletionReason,
      entry.block.name, entry.goal.title,
      ...entry.task.comments.map(comment => comment.text)
    ].join(" ").toLocaleLowerCase("ru-RU");
    return haystack.includes(query.toLocaleLowerCase("ru-RU"));
  }

  function taskMatchesFilters(entry) {
    const task = entry.task;
    const filters = state.filters;
    if (!visibilitySettings().cancelled && task.status === "cancelled") return false;
    if (filters.status !== "all" && task.status !== filters.status) return false;
    if (filters.type === "planned" && task.isExtra) return false;
    if (filters.type === "extra" && !task.isExtra) return false;
    if (filters.overdueOnly && !isTaskOverdue(task)) return false;
    return taskMatchesSearch(entry, filters.search);
  }

  function parentEntriesForWeek(project, isoWeekYear, isoWeek) {
    return projectTaskEntries(project).filter(entry => !entry.task.parentTaskId && entry.task.isoWeekYear === Number(isoWeekYear) && entry.task.isoWeek === Number(isoWeek));
  }

  function parentEntriesForMonth(project, year, month) {
    return projectTaskEntries(project).filter(entry => !entry.task.parentTaskId && taskMatchesMonth(entry.task, year, month));
  }

  function progressForEntries(entries) {
    const tasks = entries.flatMap(entry => [entry.task, ...entry.allocation.tasks.filter(task => task.parentTaskId === entry.task.id)]);
    return periodProgress(tasks);
  }

  function latestReportComment(task) {
    return [...task.comments].reverse().find(comment => comment.visibility === "public" && !comment.excludedFromReport) || null;
  }

  function summaryTaskItem(entry) {
    const comment = latestReportComment(entry.task);
    return {
      taskId: entry.task.id,
      title: entry.task.title,
      status: entry.task.status,
      progress: finalTaskProgress(entry.task, entry.allocation.tasks),
      isExtra: entry.task.isExtra,
      reason: normalizeText(entry.task.nonCompletionReason),
      comment: comment?.text || ""
    };
  }

  function taskItemLine(item, includeReason = false) {
    const base = `${item.title} — ${Math.round(item.progress)}%`;
    if (!includeReason) return base;
    if (item.reason) return `${base}. Причина: ${item.reason}`;
    if (item.comment) return `${base}. Комментарий: ${item.comment}`;
    return `${base}. Причина не указана`;
  }

  function buildDisplaySections(content) {
    const lines = (items, empty, reason = false) => items.length ? items.map(item => taskItemLine(item, reason)).join("\n") : empty;
    if (content.periodType === "week") {
      return {
        completedPlanned: lines(content.completedPlanned, "Выполненных плановых задач нет."),
        completedExtra: lines(content.completedExtra, "Выполненных extra-задач нет."),
        inProgress: lines(content.inProgress, "Задач в работе нет."),
        problems: lines(content.problems, "Невыполненных, перенесённых и просроченных задач нет.", true),
        nextPlan: content.nextPlan.length ? content.nextPlan.map(item => item.title).join("\n") : "Задач на следующую неделю пока нет."
      };
    }
    return {
      completedPlanned: lines(content.completedPlanned, "Выполненных плановых задач нет."),
      completedExtra: lines(content.completedExtra, "Выполненных extra-задач нет."),
      unfinished: lines(content.unfinished, "Незавершённых, перенесённых и просроченных задач нет.", true),
      nextPlan: content.nextPlan.length ? content.nextPlan.map(item => item.title).join("\n") : "Задач на следующий месяц пока нет."
    };
  }

  function generateWeeklyContent(project, isoWeekYear, isoWeek) {
    const entries = parentEntriesForWeek(project, isoWeekYear, isoWeek);
    const progress = progressForEntries(entries);
    const items = entries.map(summaryTaskItem);
    const next = shiftWeek(isoWeekYear, isoWeek, 1);
    const nextPlan = parentEntriesForWeek(project, next.isoWeekYear, next.isoWeek)
      .filter(entry => !["done", "cancelled"].includes(entry.task.status)).map(summaryTaskItem);
    const content = {
      periodType: "week",
      plannedProgress: progress.planned,
      actualProgress: progress.actual,
      completedPlanned: items.filter(item => !item.isExtra && item.status === "done"),
      completedExtra: items.filter(item => item.isExtra && item.status === "done"),
      inProgress: items.filter(item => item.status === "in-progress"),
      problems: items.filter(item => ["moved", "cancelled"].includes(item.status) || (item.status !== "done" && isTaskOverdue(entries.find(entry => entry.task.id === item.taskId).task))),
      nextPlan
    };
    content.displaySections = buildDisplaySections(content);
    return content;
  }

  function nextMonthPeriod(year, month) {
    return month === 12 ? { year: Number(year) + 1, month: 1 } : { year: Number(year), month: Number(month) + 1 };
  }

  function generateMonthlyContent(project, year, month) {
    const entries = parentEntriesForMonth(project, year, month);
    const progress = progressForEntries(entries);
    const items = entries.map(summaryTaskItem);
    const next = nextMonthPeriod(year, month);
    const nextPlan = parentEntriesForMonth(project, next.year, next.month)
      .filter(entry => !["done", "cancelled"].includes(entry.task.status)).map(summaryTaskItem);
    const weekGroups = new Map();
    entries.forEach(entry => {
      const key = `${entry.task.isoWeekYear}-${entry.task.isoWeek}`;
      if (!weekGroups.has(key)) weekGroups.set(key, []);
      weekGroups.get(key).push(entry);
    });
    const content = {
      periodType: "month",
      plannedProgress: progress.planned,
      actualProgress: progress.actual,
      difference: progress.actual - progress.planned,
      completedPlanned: items.filter(item => !item.isExtra && item.status === "done"),
      completedExtra: items.filter(item => item.isExtra && item.status === "done"),
      unfinished: items.filter(item => item.status !== "done"),
      weeklyDynamics: [...weekGroups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, group]) => ({ key, ...progressForEntries(group) })),
      nextPlan
    };
    content.displaySections = buildDisplaySections(content);
    return content;
  }

  function findWeeklySummary(project, isoWeekYear, isoWeek) {
    return project.weeklySummaries.find(summary => summary.isoWeekYear === Number(isoWeekYear) && summary.isoWeek === Number(isoWeek)) || null;
  }

  function findMonthlySummary(project, year, month) {
    return project.monthlySummaries.find(summary => summary.year === Number(year) && summary.month === Number(month)) || null;
  }

  function createSummaryRecord(periodType, period, generatedContent) {
    const timestamp = nowIso();
    return {
      id: uid(), projectId: state.currentProject.id, periodType, ...period, generatedContent,
      manualConclusion: "", nextPeriodPlanAddition: "",
      achievements: "", problemsRisks: "", isStale: false,
      generatedAt: timestamp, updatedAt: timestamp
    };
  }

  function validateMeta(meta) {
    if (!meta || typeof meta !== "object") throw new PlannerStorageError("Индекс планировщика имеет неверный формат.");
    if (meta.schemaVersion !== CURRENT_SCHEMA_VERSION) throw new PlannerStorageError("Версия индекса не поддерживается.");
    if (!Array.isArray(meta.projectIds)) throw new PlannerStorageError("В индексе отсутствует список проектов.");
    meta.projectIds = [...new Set(meta.projectIds.filter(isSafeId))];
    if (!meta.settings || typeof meta.settings !== "object") meta.settings = {};
    if (!Object.keys(VIEW_LABELS).includes(meta.lastOpenedView) && meta.lastOpenedView !== "year") meta.lastOpenedView = "week";
    return meta;
  }

  function validateTaskCollection(tasks, context, registerId) {
    const taskIds = new Set();
    tasks.forEach(task => {
      if (!task || typeof task !== "object" || !normalizeText(task.title)) throw new PlannerStorageError("Повреждена задача.");
      registerId(task.id, `Задача «${task.title}»`);
      taskIds.add(task.id);
      if (!STATUSES.some(status => status.value === task.status)) throw new PlannerStorageError(`У задачи «${task.title}» некорректный статус.`);
      if (!Number.isFinite(Number(task.progress)) || Number(task.progress) < 0 || Number(task.progress) > 100) throw new PlannerStorageError(`У задачи «${task.title}» некорректный прогресс.`);
      if (task.manualProgressEnabled && (!Number.isFinite(Number(task.manualProgress)) || Number(task.manualProgress) < 0 || Number(task.manualProgress) > 100)) {
        throw new PlannerStorageError(`У задачи «${task.title}» некорректная ручная корректировка.`);
      }
      if (task.scheduleType === "date") {
        if (!isWorkingDate(task.dueDate)) throw new PlannerStorageError(`У задачи «${task.title}» некорректная рабочая дата.`);
        Object.assign(task, taskScheduleFromInput({ scheduleType: "date", dueDate: task.dueDate }));
      } else if (task.scheduleType === "week") {
        if (!weekIntersectsMonth(task.year, task.month, task.isoWeekYear, task.isoWeek)) throw new PlannerStorageError(`Неделя задачи «${task.title}» не пересекается с выбранным месяцем.`);
      } else {
        throw new PlannerStorageError(`У задачи «${task.title}» отсутствует тип срока.`);
      }
      if (["moved", "cancelled"].includes(task.status) && !normalizeText(task.nonCompletionReason)) throw new PlannerStorageError(`У задачи «${task.title}» не указана причина.`);
      if (task.url && normalizeUrl(task.url) === null) throw new PlannerStorageError(`У задачи «${task.title}» некорректная ссылка.`);
      task.projectId = context.projectId;
      task.blockId = context.blockId;
      task.goalId = context.goalId;
      task.monthlyAllocationId = context.monthlyAllocationId;
      task.comments = Array.isArray(task.comments) ? task.comments : [];
      task.comments.forEach(comment => {
        if (!comment || !normalizeText(comment.text) || !["public", "internal"].includes(comment.visibility)) throw new PlannerStorageError(`Повреждён комментарий задачи «${task.title}».`);
        registerId(comment.id, `Комментарий задачи «${task.title}»`);
        comment.excludedFromReport = Boolean(comment.excludedFromReport);
      });
    });
    tasks.forEach(task => {
      if (task.parentTaskId !== null && task.parentTaskId !== undefined) {
        if (!taskIds.has(task.parentTaskId)) throw new PlannerStorageError(`У подзадачи «${task.title}» не найдена родительская задача.`);
        const parent = tasks.find(item => item.id === task.parentTaskId);
        if (parent.parentTaskId) throw new PlannerStorageError("Вложенность подзадач глубже одного уровня запрещена.");
        task.isExtra = Boolean(parent.isExtra);
      } else {
        task.parentTaskId = null;
      }
    });
  }

  function validateProject(project) {
    if (!project || typeof project !== "object") throw new PlannerStorageError("Проект имеет неверный формат.");
    if (!isSafeId(project.id)) throw new PlannerStorageError("У проекта отсутствует корректный ID.");
    if (!normalizeText(project.name)) throw new PlannerStorageError("У проекта отсутствует название.");
    if (!Number.isInteger(Number(project.planningYear)) || Number(project.planningYear) < 2000 || Number(project.planningYear) > 2100) {
      throw new PlannerStorageError("У проекта указан некорректный плановый год.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(project.targetEndDate || "")) throw new PlannerStorageError("У проекта указана некорректная целевая дата.");
    if (!Array.isArray(project.blocks)) throw new PlannerStorageError("У проекта повреждена структура блоков.");
    const usedIds = new Set([project.id]);
    const registerId = (id, label) => {
      if (!isSafeId(id)) throw new PlannerStorageError(`${label}: некорректный ID.`);
      if (usedIds.has(id)) throw new PlannerStorageError(`${label}: ID повторяется.`);
      usedIds.add(id);
    };
    project.weeklySummaries = Array.isArray(project.weeklySummaries) ? project.weeklySummaries : [];
    project.monthlySummaries = Array.isArray(project.monthlySummaries) ? project.monthlySummaries : [];
    const validateSummary = (summary, type, index) => {
      const label = type === "week" ? `Недельный итог №${index + 1}` : `Месячный итог №${index + 1}`;
      if (!summary || typeof summary !== "object") throw new PlannerStorageError(`${label} повреждён.`);
      registerId(summary.id, label);
      if (summary.periodType !== type || !summary.generatedContent || typeof summary.generatedContent !== "object") {
        throw new PlannerStorageError(`${label} имеет неверный формат.`);
      }
      if (type === "week") {
        if (!Number.isInteger(Number(summary.isoWeekYear)) || Number(summary.isoWeekYear) < 2000 || Number(summary.isoWeekYear) > 2100 || !Number.isInteger(Number(summary.isoWeek)) || Number(summary.isoWeek) < 1 || Number(summary.isoWeek) > 53) {
          throw new PlannerStorageError(`${label} содержит некорректный период.`);
        }
        summary.isoWeekYear = Number(summary.isoWeekYear);
        summary.isoWeek = Number(summary.isoWeek);
      } else {
        if (!Number.isInteger(Number(summary.year)) || Number(summary.year) < 2000 || Number(summary.year) > 2100 || !Number.isInteger(Number(summary.month)) || Number(summary.month) < 1 || Number(summary.month) > 12) {
          throw new PlannerStorageError(`${label} содержит некорректный период.`);
        }
        summary.year = Number(summary.year);
        summary.month = Number(summary.month);
      }
      summary.projectId = project.id;
      summary.manualConclusion = normalizeText(summary.manualConclusion);
      summary.nextPeriodPlanAddition = normalizeText(summary.nextPeriodPlanAddition);
      summary.achievements = normalizeText(summary.achievements);
      summary.problemsRisks = normalizeText(summary.problemsRisks);
      summary.isStale = Boolean(summary.isStale);
    };
    project.weeklySummaries.forEach((summary, index) => validateSummary(summary, "week", index));
    project.monthlySummaries.forEach((summary, index) => validateSummary(summary, "month", index));
    project.blocks.forEach((block, index) => {
      if (!normalizeText(block.name) || !Array.isArray(block.goals)) {
        throw new PlannerStorageError(`Повреждён блок №${index + 1}.`);
      }
      registerId(block.id, `Блок «${block.name}»`);
      block.sortOrder = Number.isInteger(block.sortOrder) ? block.sortOrder : index;
      block.goals.forEach(goal => {
        if (!normalizeText(goal.title) || !Array.isArray(goal.monthlyAllocations)) {
          throw new PlannerStorageError(`Повреждена цель в блоке «${block.name}».`);
        }
        registerId(goal.id, `Цель «${goal.title}»`);
        if (!STATUSES.some(status => status.value === goal.status)) goal.status = "not-started";
        goal.blockId = block.id;
        let totalWeight = 0;
        const allocationMonths = new Set();
        goal.monthlyAllocations.forEach(allocation => {
          const month = Number(allocation.month);
          const year = Number(allocation.year);
          const weight = Number(allocation.plannedWeight);
          if (!normalizeText(allocation.title) || !Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isFinite(weight) || weight <= 0 || weight > 100) {
            throw new PlannerStorageError(`Повреждён месячный план цели «${goal.title}».`);
          }
          registerId(allocation.id, `Месячный план «${allocation.title}»`);
          const monthKey = `${year}-${month}`;
          if (allocationMonths.has(monthKey)) throw new PlannerStorageError(`В цели «${goal.title}» повторяется один месяц.`);
          allocationMonths.add(monthKey);
          totalWeight += weight;
          allocation.goalId = goal.id;
          allocation.tasks = Array.isArray(allocation.tasks) ? allocation.tasks : [];
          validateTaskCollection(allocation.tasks, {
            projectId: project.id,
            blockId: block.id,
            goalId: goal.id,
            monthlyAllocationId: allocation.id
          }, registerId);
        });
        if (totalWeight > 100) throw new PlannerStorageError(`Распределение цели «${goal.title}» превышает 100%.`);
      });
    });
    return project;
  }

  function migrateV0ToV1(data, kind) {
    if (kind === "meta") {
      return {
        schemaVersion: 1,
        projectIds: Array.isArray(data.projectIds) ? data.projectIds : [],
        settings: data.settings && typeof data.settings === "object" ? data.settings : {},
        lastOpenedProjectId: data.lastOpenedProjectId || null,
        lastOpenedView: data.lastOpenedView || "week"
      };
    }
    const project = data.project || data;
    return { schemaVersion: 1, project };
  }

  const MIGRATIONS = { 0: migrateV0ToV1 };

  function migrateData(data, kind) {
    let working = deepClone(data);
    let version = Number.isInteger(working.schemaVersion) ? working.schemaVersion : 0;
    if (version > CURRENT_SCHEMA_VERSION) {
      throw new PlannerStorageError("Данные созданы более новой версией приложения.");
    }
    while (version < CURRENT_SCHEMA_VERSION) {
      const migration = MIGRATIONS[version];
      if (!migration) throw new PlannerStorageError(`Нет миграции для версии ${version}.`);
      working = migration(working, kind);
      version = working.schemaVersion;
    }
    return working;
  }

  const storage = {
    readRaw(key) {
      return localStorage.getItem(key);
    },

    writeRaw(key, value) {
      try {
        localStorage.setItem(key, value);
      } catch (error) {
        throw new PlannerStorageError("Браузер не смог сохранить изменения. Создайте резервную копию данных.", error);
      }
    },

    removeRaw(key) {
      try {
        localStorage.removeItem(key);
      } catch (error) {
        throw new PlannerStorageError("Не удалось удалить данные из браузера.", error);
      }
    },

    loadMeta() {
      const raw = this.readRaw(META_KEY);
      if (!raw) return defaultMeta();
      const migrated = migrateData(safeJsonParse(raw, "индекс"), "meta");
      return validateMeta(migrated);
    },

    saveMeta(meta) {
      const copy = validateMeta(deepClone(meta));
      this.writeRaw(META_KEY, JSON.stringify(copy));
      return copy;
    },

    loadProject(id) {
      const raw = this.readRaw(`${PROJECT_KEY_PREFIX}${id}`);
      if (!raw) throw new PlannerStorageError("Данные проекта не найдены.");
      const migrated = migrateData(safeJsonParse(raw, `проект ${id}`), "project");
      if (!migrated.project) throw new PlannerStorageError("В записи отсутствует проект.");
      return validateProject(migrated.project);
    },

    saveProject(project) {
      const validProject = validateProject(deepClone(project));
      const record = { schemaVersion: CURRENT_SCHEMA_VERSION, project: validProject };
      this.writeRaw(`${PROJECT_KEY_PREFIX}${project.id}`, JSON.stringify(record));
      return validProject;
    },

    addProject(project, meta) {
      const projectKey = `${PROJECT_KEY_PREFIX}${project.id}`;
      const previousProjectRaw = this.readRaw(projectKey);
      const previousMetaRaw = this.readRaw(META_KEY);
      try {
        this.saveProject(project);
        this.saveMeta(meta);
      } catch (error) {
        try {
          if (previousProjectRaw === null) this.removeRaw(projectKey);
          else this.writeRaw(projectKey, previousProjectRaw);
          if (previousMetaRaw === null) this.removeRaw(META_KEY);
          else this.writeRaw(META_KEY, previousMetaRaw);
        } catch (_) {
          // Исходная ошибка важнее ошибки отката.
        }
        throw error;
      }
    },

    deleteProject(id, nextMeta) {
      const key = `${PROJECT_KEY_PREFIX}${id}`;
      const projectRaw = this.readRaw(key);
      const metaRaw = this.readRaw(META_KEY);
      try {
        this.removeRaw(key);
        this.saveMeta(nextMeta);
      } catch (error) {
        try {
          if (projectRaw !== null) this.writeRaw(key, projectRaw);
          if (metaRaw !== null) this.writeRaw(META_KEY, metaRaw);
        } catch (_) {
          // Исходная ошибка важнее ошибки отката.
        }
        throw error;
      }
    },

    estimateBytes() {
      let total = 0;
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key === META_KEY || key === LEGACY_KEY || key === LEGACY_BACKUP_KEY || key?.startsWith(PROJECT_KEY_PREFIX)) {
          const value = localStorage.getItem(key) || "";
          total += new Blob([key, value]).size;
        }
      }
      return total;
    },

    migrateLegacyRootIfNeeded() {
      if (this.readRaw(META_KEY) || !this.readRaw(LEGACY_KEY)) return false;
      const raw = this.readRaw(LEGACY_KEY);
      const legacy = safeJsonParse(raw, "старый формат");
      if (Number(legacy.schemaVersion || 0) > CURRENT_SCHEMA_VERSION) {
        throw new PlannerStorageError("Старые данные созданы более новой версией приложения.");
      }
      const projects = Array.isArray(legacy.projects) ? legacy.projects.map(validateProject) : [];
      const nextMeta = {
        ...defaultMeta(),
        projectIds: projects.map(project => project.id),
        settings: legacy.settings || {},
        lastOpenedProjectId: legacy.lastOpenedProjectId || projects[0]?.id || null,
        lastOpenedView: legacy.lastOpenedView || "week"
      };
      this.writeRaw(LEGACY_BACKUP_KEY, raw);
      projects.forEach(project => this.saveProject(project));
      this.saveMeta(nextMeta);
      return true;
    }
  };

  function buildProjectExport(project = state.currentProject) {
    return {
      backupType: "project",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      exportedAt: nowIso(),
      applicationName: "Рабочий планировщик",
      project: deepClone(validateProject(deepClone(project)))
    };
  }

  function buildFullBackup() {
    const projects = state.meta.projectIds.map(id => storage.loadProject(id));
    return {
      backupType: "full",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      exportedAt: nowIso(),
      applicationName: "Рабочий планировщик",
      settings: deepClone(state.meta.settings || {}),
      lastOpenedProjectId: state.meta.lastOpenedProjectId,
      lastOpenedView: state.meta.lastOpenedView,
      projects: projects.map(project => deepClone(project))
    };
  }

  function safeFilename(value) {
    return normalizeText(value).toLocaleLowerCase("ru-RU").replace(/[^a-zа-яё0-9]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "project";
  }

  function downloadJson(data, filename) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function parseImportPayload(input) {
    if (!input || typeof input !== "object") throw new PlannerStorageError("Файл не содержит объект данных.");
    const version = Number.isInteger(input.schemaVersion) ? input.schemaVersion : 0;
    if (version > CURRENT_SCHEMA_VERSION) throw new PlannerStorageError("Файл создан более новой версией приложения.");
    const type = input.backupType || (input.project ? "project" : (Array.isArray(input.projects) ? "full" : "unknown"));
    if (type === "project") {
      if (!input.project) throw new PlannerStorageError("В файле отсутствует проект.");
      const migrated = migrateData({ schemaVersion: version, project: input.project }, "project");
      return { type: "project", schemaVersion: CURRENT_SCHEMA_VERSION, exportedAt: input.exportedAt || null, project: validateProject(migrated.project) };
    }
    if (type === "full") {
      if (!Array.isArray(input.projects)) throw new PlannerStorageError("В полном бэкапе отсутствует список проектов.");
      const projects = input.projects.map(project => validateProject(migrateData({ schemaVersion: version, project }, "project").project));
      return {
        type: "full", schemaVersion: CURRENT_SCHEMA_VERSION, exportedAt: input.exportedAt || null,
        settings: input.settings && typeof input.settings === "object" ? deepClone(input.settings) : {},
        lastOpenedProjectId: input.lastOpenedProjectId || null,
        lastOpenedView: input.lastOpenedView || "week", projects
      };
    }
    throw new PlannerStorageError("Тип резервного файла не распознан.");
  }

  function remapProjectIds(source, fixedProjectId = null) {
    const project = deepClone(source);
    const idMap = new Map();
    const mapId = (oldId, fixed = null) => {
      const next = fixed || uid();
      idMap.set(oldId, next);
      return next;
    };
    const oldProjectId = project.id;
    project.id = mapId(oldProjectId, fixedProjectId);
    project.blocks.forEach(block => {
      block.id = mapId(block.id);
      block.goals.forEach(goal => {
        goal.id = mapId(goal.id);
        goal.monthlyAllocations.forEach(allocation => {
          allocation.id = mapId(allocation.id);
          allocation.tasks.forEach(task => { task.id = mapId(task.id); });
          allocation.tasks.forEach(task => task.comments.forEach(comment => { comment.id = mapId(comment.id); }));
        });
      });
    });
    [...project.weeklySummaries, ...project.monthlySummaries].forEach(summary => { summary.id = mapId(summary.id); });
    project.blocks.forEach(block => {
      block.goals.forEach(goal => {
        goal.blockId = block.id;
        goal.monthlyAllocations.forEach(allocation => {
          allocation.goalId = goal.id;
          allocation.tasks.forEach(task => {
            task.projectId = project.id;
            task.blockId = block.id;
            task.goalId = goal.id;
            task.monthlyAllocationId = allocation.id;
            task.parentTaskId = task.parentTaskId ? idMap.get(task.parentTaskId) : null;
          });
        });
      });
    });
    [...project.weeklySummaries, ...project.monthlySummaries].forEach(summary => {
      summary.projectId = project.id;
      Object.values(summary.generatedContent || {}).forEach(value => {
        if (Array.isArray(value)) value.forEach(item => { if (item && item.taskId && idMap.has(item.taskId)) item.taskId = idMap.get(item.taskId); });
      });
    });
    return validateProject(project);
  }

  function snapshotPlannerStorage() {
    const snapshot = new Map();
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key === META_KEY || key?.startsWith(PROJECT_KEY_PREFIX)) snapshot.set(key, localStorage.getItem(key));
    }
    return snapshot;
  }

  function restoreStorageSnapshot(snapshot) {
    const keys = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key === META_KEY || key?.startsWith(PROJECT_KEY_PREFIX)) keys.push(key);
    }
    keys.forEach(key => storage.removeRaw(key));
    snapshot.forEach((value, key) => storage.writeRaw(key, value));
  }

  function importProjectAsNew(payload) {
    const project = remapProjectIds(payload.project);
    const existingNames = state.meta.projectIds.flatMap(id => {
      try { return [storage.loadProject(id).name]; } catch (_) { return []; }
    });
    if (existingNames.includes(project.name)) project.name = `${project.name} (импорт)`;
    const nextMeta = deepClone(state.meta);
    nextMeta.projectIds.push(project.id);
    nextMeta.lastOpenedProjectId = project.id;
    storage.addProject(project, nextMeta);
    state.meta = nextMeta;
    state.currentProject = project;
    return project;
  }

  function replaceProjectFromImport(payload, targetProjectId) {
    const project = remapProjectIds(payload.project, targetProjectId);
    const key = `${PROJECT_KEY_PREFIX}${targetProjectId}`;
    const oldRaw = storage.readRaw(key);
    try {
      storage.saveProject(project);
      storage.loadProject(targetProjectId);
    } catch (error) {
      if (oldRaw !== null) storage.writeRaw(key, oldRaw);
      throw error;
    }
    if (state.currentProject?.id === targetProjectId) state.currentProject = project;
    return project;
  }

  function restoreFullBackup(payload) {
    const projects = payload.projects.map(project => remapProjectIds(project));
    const preferredIndex = payload.projects.findIndex(project => project.id === payload.lastOpenedProjectId);
    const snapshot = snapshotPlannerStorage();
    const nextMeta = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      projectIds: projects.map(project => project.id),
      settings: deepClone(payload.settings || {}),
      lastOpenedProjectId: projects[preferredIndex >= 0 ? preferredIndex : 0]?.id || null,
      lastOpenedView: ["week", "year", "month", "summaries", "dashboard"].includes(payload.lastOpenedView) ? payload.lastOpenedView : "week"
    };
    try {
      projects.forEach(project => storage.saveProject(project));
      storage.saveMeta(nextMeta);
      projects.forEach(project => storage.loadProject(project.id));
      [...snapshot.keys()].filter(key => key.startsWith(PROJECT_KEY_PREFIX) && !nextMeta.projectIds.some(id => key === `${PROJECT_KEY_PREFIX}${id}`)).forEach(key => storage.removeRaw(key));
    } catch (error) {
      restoreStorageSnapshot(snapshot);
      throw error;
    }
    state.meta = nextMeta;
    state.currentView = nextMeta.lastOpenedView;
    state.currentProject = projects[preferredIndex >= 0 ? preferredIndex : 0] || projects[0] || null;
    return projects;
  }

  function statusLabel(value) {
    return STATUSES.find(status => status.value === value)?.label || "Не начато";
  }

  function statusOptions(selected) {
    return STATUSES.map(status => `<option value="${status.value}" ${status.value === selected ? "selected" : ""}>${status.label}</option>`).join("");
  }

  function monthOptions(selected) {
    return MONTHS.map((month, index) => `<option value="${index + 1}" ${Number(selected) === index + 1 ? "selected" : ""}>${month}</option>`).join("");
  }

  function fieldError(name) {
    return `<span class="field-error" data-error-for="${name}" hidden></span>`;
  }

  function setFieldError(name, message) {
    const field = elements.entityForm.elements.namedItem(name);
    const error = elements.formFields.querySelector(`[data-error-for="${name}"]`);
    if (field) field.setAttribute("aria-invalid", message ? "true" : "false");
    if (error) {
      error.textContent = message || "";
      error.hidden = !message;
    }
  }

  function clearFieldErrors() {
    elements.formFields.querySelectorAll("[data-error-for]").forEach(error => {
      error.hidden = true;
      error.textContent = "";
    });
    elements.formFields.querySelectorAll("[aria-invalid]").forEach(field => field.setAttribute("aria-invalid", "false"));
  }

  function validateProjectInput(data) {
    const errors = {};
    if (!normalizeText(data.name)) errors.name = "Введите название проекта.";
    else if (normalizeText(data.name).length > 120) errors.name = "Не более 120 символов.";
    if (normalizeText(data.description).length > 2000) errors.description = "Не более 2000 символов.";
    const year = Number(data.planningYear);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) errors.planningYear = "Укажите год от 2000 до 2100.";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data.targetEndDate || "")) errors.targetEndDate = "Укажите корректную дату.";
    return errors;
  }

  function validateBlockInput(data) {
    const errors = {};
    if (!normalizeText(data.name)) errors.name = "Введите название блока.";
    else if (normalizeText(data.name).length > 120) errors.name = "Не более 120 символов.";
    if (normalizeText(data.description).length > 1000) errors.description = "Не более 1000 символов.";
    return errors;
  }

  function validateGoalInput(data) {
    const errors = {};
    if (!normalizeText(data.title)) errors.title = "Введите название цели.";
    else if (normalizeText(data.title).length > 200) errors.title = "Не более 200 символов.";
    if (normalizeText(data.description).length > 3000) errors.description = "Не более 3000 символов.";
    if (!STATUSES.some(status => status.value === data.status)) errors.status = "Выберите статус.";
    if (data.manualProgressEnabled) {
      const progress = Number(data.manualProgress);
      if (!Number.isFinite(progress) || progress < 0 || progress > 100) errors.manualProgress = "Укажите число от 0 до 100.";
    }
    return errors;
  }

  function validateAllocationInput(data, goal, editingId = null) {
    const errors = {};
    if (!normalizeText(data.title)) errors.title = "Введите название месячного плана.";
    const year = Number(data.year);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) errors.year = "Укажите корректный год.";
    const month = Number(data.month);
    if (!Number.isInteger(month) || month < 1 || month > 12) errors.month = "Выберите месяц.";
    const weight = Number(data.plannedWeight);
    if (!Number.isFinite(weight) || weight <= 0 || weight > 100) errors.plannedWeight = "Вклад должен быть больше 0 и не больше 100%.";
    const duplicate = goal.monthlyAllocations.some(item => item.id !== editingId && item.year === year && item.month === month);
    if (duplicate) errors.month = "Этот месяц уже добавлен к цели.";
    const otherWeight = goal.monthlyAllocations.filter(item => item.id !== editingId).reduce((sum, item) => sum + Number(item.plannedWeight || 0), 0);
    if (Number.isFinite(weight) && otherWeight + weight > 100) errors.plannedWeight = `Общая сумма не может превышать 100%. Сейчас получится ${otherWeight + weight}%.`;
    return errors;
  }

  function validateTaskInput(data) {
    const errors = {};
    if (!normalizeText(data.title)) errors.title = "Введите название задачи.";
    else if (normalizeText(data.title).length > 200) errors.title = "Не более 200 символов.";
    if (normalizeText(data.description).length > 5000) errors.description = "Не более 5000 символов.";
    if (!STATUSES.some(status => status.value === data.status)) errors.status = "Выберите статус.";
    const progress = Number(data.progress);
    if (!Number.isFinite(progress) || progress < 0 || progress > 100) errors.progress = "Укажите число от 0 до 100.";
    if (data.manualProgressEnabled) {
      const manual = Number(data.manualProgress);
      if (!Number.isFinite(manual) || manual < 0 || manual > 100) errors.manualProgress = "Укажите число от 0 до 100.";
    }
    if (data.scheduleType === "date") {
      if (!isWorkingDate(data.dueDate)) errors.dueDate = "Выберите рабочий день с понедельника по пятницу.";
    } else if (data.scheduleType === "week") {
      const year = Number(data.year);
      const month = Number(data.month);
      const isoYear = Number(data.isoWeekYear);
      const week = Number(data.isoWeek);
      if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(isoYear) || isoYear < 2000 || isoYear > 2100 || !Number.isInteger(week) || week < 1 || week > 53 || !weekIntersectsMonth(year, month, isoYear, week)) {
        errors.isoWeek = "Выбранная неделя не пересекается с указанным месяцем.";
      }
    } else {
      errors.scheduleType = "Выберите тип срока.";
    }
    if (["moved", "cancelled"].includes(data.status) && !normalizeText(data.nonCompletionReason)) errors.nonCompletionReason = "Для переноса или отмены укажите причину.";
    if (normalizeText(data.url) && normalizeUrl(data.url) === null) errors.url = "Разрешены только корректные ссылки http/https.";
    return errors;
  }

  function validateCommentInput(data) {
    const errors = {};
    if (!normalizeText(data.text)) errors.text = "Введите комментарий.";
    else if (normalizeText(data.text).length > 3000) errors.text = "Не более 3000 символов.";
    if (!["public", "internal"].includes(data.visibility)) errors.visibility = "Выберите видимость.";
    return errors;
  }

  function hasErrors(errors) {
    Object.entries(errors).forEach(([name, message]) => setFieldError(name, message));
    return Object.keys(errors).length > 0;
  }

  function touch(entity) {
    entity.updatedAt = nowIso();
  }

  function normalizeBlockOrder(project) {
    project.blocks.forEach((block, index) => { block.sortOrder = index; });
  }

  function markSummariesStale(project, changedTasks = null) {
    const tasks = changedTasks ? (Array.isArray(changedTasks) ? changedTasks : [changedTasks]) : null;
    [...project.weeklySummaries, ...project.monthlySummaries].forEach(summary => {
      const affected = !tasks || tasks.some(task => summary.periodType === "week"
        ? summary.isoWeekYear === task.isoWeekYear && summary.isoWeek === task.isoWeek
        : summary.year === task.year && summary.month === task.month);
      if (affected) {
        summary.isStale = true;
        summary.updatedAt = nowIso();
      }
    });
  }

  function findBlock(blockId) {
    return state.currentProject?.blocks.find(block => block.id === blockId) || null;
  }

  function findGoal(blockId, goalId) {
    return findBlock(blockId)?.goals.find(goal => goal.id === goalId) || null;
  }

  function findAllocation(blockId, goalId, allocationId) {
    return findGoal(blockId, goalId)?.monthlyAllocations.find(allocation => allocation.id === allocationId) || null;
  }

  function findTask(blockId, goalId, allocationId, taskId) {
    return findAllocation(blockId, goalId, allocationId)?.tasks.find(task => task.id === taskId) || null;
  }

  function findTaskLocation(project, taskId) {
    for (const block of project.blocks) {
      for (const goal of block.goals) {
        for (const allocation of goal.monthlyAllocations) {
          const task = allocation.tasks.find(item => item.id === taskId);
          if (task) return { block, goal, allocation, task };
        }
      }
    }
    return null;
  }

  function allParentTasks(project) {
    return project.blocks.flatMap(block => block.goals.flatMap(goal => goal.monthlyAllocations.flatMap(allocation => allocation.tasks.filter(task => !task.parentTaskId))));
  }

  function countGoalChildren(goal) {
    return goal.monthlyAllocations.reduce((totals, allocation) => {
      totals.allocations += 1;
      totals.tasks += allocation.tasks.filter(task => !task.parentTaskId).length;
      totals.subtasks += allocation.tasks.filter(task => task.parentTaskId).length;
      allocation.tasks.forEach(task => {
        totals.comments += Array.isArray(task.comments) ? task.comments.length : 0;
      });
      return totals;
    }, { allocations: 0, tasks: 0, subtasks: 0, comments: 0 });
  }

  function countBlockChildren(block) {
    return block.goals.reduce((totals, goal) => {
      const children = countGoalChildren(goal);
      totals.goals += 1;
      totals.allocations += children.allocations;
      totals.tasks += children.tasks;
      totals.subtasks += children.subtasks;
      totals.comments += children.comments;
      return totals;
    }, { goals: 0, allocations: 0, tasks: 0, subtasks: 0, comments: 0 });
  }

  function saveCurrentProject(successMessage = "Изменения сохранены") {
    if (!state.currentProject) return false;
    touch(state.currentProject);
    try {
      state.currentProject = storage.saveProject(state.currentProject);
      state.brokenProjects.delete(state.currentProject.id);
      updateStorageIndicator();
      render();
      if (successMessage) showToast(successMessage);
      return true;
    } catch (error) {
      showToast(error.message || "Изменения не сохранены", "error", 6000);
      return false;
    }
  }

  function saveMetaOnly() {
    try {
      state.meta = storage.saveMeta(state.meta);
      updateStorageIndicator();
      return true;
    } catch (error) {
      showToast(error.message, "error", 6000);
      return false;
    }
  }

  function updateStorageIndicator() {
    const bytes = storage.estimateBytes();
    const mb = bytes / 1024 / 1024;
    if (bytes >= STORAGE_CRITICAL_BYTES) {
      elements.storageUsage.textContent = `${mb.toFixed(1)} МиБ — почти заполнено`;
      elements.storageUsage.closest(".sidebar-note")?.classList.add("storage-warning");
    } else if (bytes >= STORAGE_WARNING_BYTES) {
      elements.storageUsage.textContent = `${mb.toFixed(1)} МиБ — хранилище заполняется`;
      elements.storageUsage.closest(".sidebar-note")?.classList.add("storage-warning");
    } else {
      elements.storageUsage.textContent = bytes ? `${mb.toFixed(2)} МиБ сохранено` : "Данные сохраняются в браузере";
      elements.storageUsage.closest(".sidebar-note")?.classList.remove("storage-warning");
    }
  }

  function showToast(message, type = "success", duration = 3200) {
    const toast = document.createElement("div");
    toast.className = `toast ${type}`;
    toast.textContent = message;
    elements.toastRegion.append(toast);
    setTimeout(() => toast.remove(), duration);
  }

  function showUndoToast(message, callback) {
    const toast = document.createElement("div");
    toast.className = "toast warning toast-with-action";
    const text = document.createElement("span");
    text.textContent = message;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Отменить";
    button.addEventListener("click", () => { toast.remove(); callback(); });
    toast.append(text, button);
    elements.toastRegion.append(toast);
    setTimeout(() => toast.remove(), 10000);
  }

  function setProjectControlsEnabled(enabled) {
    elements.projectTools.querySelectorAll('[data-action="edit-project"], [data-action="delete-project"], [data-action="export-project"], [data-action="full-backup"], [data-action="open-print"]').forEach(button => {
      button.disabled = !enabled;
    });
  }

  function populateProjectSelect() {
    elements.projectSelect.innerHTML = "";
    if (!state.meta.projectIds.length) {
      elements.projectSelect.append(new Option("Нет проектов", ""));
      elements.projectSelect.disabled = true;
      setProjectControlsEnabled(false);
      return;
    }
    elements.projectSelect.disabled = false;
    state.meta.projectIds.forEach(id => {
      let label = "Повреждённый проект";
      let disabled = false;
      try {
        label = storage.loadProject(id).name;
      } catch (error) {
        disabled = true;
        state.brokenProjects.set(id, error.message);
      }
      const option = new Option(disabled ? `⚠ ${label}` : label, id, false, id === state.currentProject?.id);
      option.disabled = disabled;
      elements.projectSelect.append(option);
    });
    setProjectControlsEnabled(Boolean(state.currentProject));
  }

  function updateNavigation() {
    elements.mainNav.querySelectorAll("[data-view]").forEach(button => {
      button.classList.toggle("active", button.dataset.view === state.currentView);
      button.setAttribute("aria-current", button.dataset.view === state.currentView ? "page" : "false");
    });
  }

  function renderEmptyApp() {
    elements.mainContent.innerHTML = `
      <section class="empty-state">
        <div>
          <div class="empty-state-visual" aria-hidden="true">＋</div>
          <p class="eyebrow">Начало работы</p>
          <h1>Создайте первый проект</h1>
          <p>Соберите годовые цели в понятную структуру, распределите их по месяцам и сохраните всё прямо в браузере.</p>
          <button class="button button-primary" type="button" data-action="create-project">Создать проект</button>
        </div>
      </section>`;
  }

  function renderPlaceholder() {
    const [title, text] = VIEW_LABELS[state.currentView];
    elements.mainContent.innerHTML = `
      <header class="page-header">
        <div>
          <p class="eyebrow">${escapeHtml(state.currentProject.name)}</p>
          <h1>${title}</h1>
          <p>${text}</p>
        </div>
      </header>
      <section class="placeholder-panel">
        <div>
          <strong>Раздел временно недоступен</strong>
          <p>Вернитесь в годовой план или выберите другой раздел в навигации.</p>
          <button class="button button-primary" type="button" data-action="open-year">Открыть годовой план</button>
        </div>
      </section>`;
  }

  function renderVisibilityPanel() {
    const visibility = visibilitySettings();
    const labels = [
      ["descriptions", "Описания"], ["history", "История комментариев"], ["links", "Ссылки"],
      ["cancelled", "Отменённые"], ["internalComments", "Внутренние комментарии"]
    ];
    return `<details class="visibility-panel"><summary>Видимость подробностей</summary><div>${labels.map(([key, label]) => `<label><input type="checkbox" data-visibility="${key}" ${visibility[key] ? "checked" : ""}> ${label}</label>`).join("")}</div></details>`;
  }

  function summaryPeriodLabel(summary) {
    if (summary.periodType === "week") return `${summary.isoWeek}-я неделя ${summary.isoWeekYear}`;
    return `${MONTHS[summary.month - 1]} ${summary.year}`;
  }

  function renderSummaryCard(summary, compact = false) {
    const sections = summary.generatedContent.displaySections;
    const automaticSections = summary.periodType === "week"
      ? [["Выполнено по плану", sections.completedPlanned], ["Выполнено Extra", sections.completedExtra], ["В работе", sections.inProgress], ["Отклонения и причины", sections.problems], ["План следующей недели", sections.nextPlan]]
      : [["Выполнено по плану", sections.completedPlanned], ["Выполнено Extra", sections.completedExtra], ["Незавершённое и причины", sections.unfinished], ["План следующего месяца", sections.nextPlan]];
    const contextData = summary.periodType === "week"
      ? `data-summary-type="week" data-summary-id="${summary.id}"`
      : `data-summary-type="month" data-summary-id="${summary.id}"`;
    return `<article class="summary-card ${summary.isStale ? "stale" : ""}">
      <header><div><p class="eyebrow">${summary.periodType === "week" ? "Недельный итог" : "Месячный итог"}</p><h3>${summaryPeriodLabel(summary)}</h3></div><div class="inline-actions">${summary.isStale ? `<span class="stale-badge">Данные изменились</span>` : `<span class="fresh-badge">Актуально</span>`}<button class="button button-secondary button-small" data-action="edit-summary" ${contextData} type="button">Редактировать</button><button class="button button-soft button-small" data-action="regenerate-summary" ${contextData} type="button">Пересчитать</button></div></header>
      <div class="summary-progress"><div><span>Исходный план</span><strong>${Math.round(summary.generatedContent.plannedProgress)}%</strong></div><div><span>Фактический прогресс</span><strong>${Math.round(summary.generatedContent.actualProgress)}%</strong></div>${summary.periodType === "month" ? `<div><span>Отклонение</span><strong>${summary.generatedContent.difference >= 0 ? "+" : ""}${Math.round(summary.generatedContent.difference)} п.п.</strong></div>` : ""}</div>
      ${compact ? "" : `<div class="summary-sections">${automaticSections.map(([title, text]) => `<section><h4>${title}</h4><p>${escapeHtml(text).replace(/\n/g, "<br>")}</p></section>`).join("")}</div>`}
      ${summary.periodType === "month" && !compact ? `<section class="weekly-dynamics"><h4>Динамика по неделям</h4><div>${summary.generatedContent.weeklyDynamics.length ? summary.generatedContent.weeklyDynamics.map(item => `<span><b>${escapeHtml(item.key)}</b> План ${Math.round(item.planned)}% · Факт ${Math.round(item.actual)}%</span>`).join("") : "Нет данных по неделям."}</div></section>` : ""}
      ${summary.periodType === "month" && !compact ? `<div class="manual-summary-grid"><section><h4>Основные достижения</h4><p>${summary.achievements ? escapeHtml(summary.achievements) : "Не заполнено."}</p></section><section><h4>Проблемы и риски</h4><p>${summary.problemsRisks ? escapeHtml(summary.problemsRisks) : "Не заполнено."}</p></section></div>` : ""}
      ${!compact ? `<section class="manual-conclusion"><h4>Ручной вывод</h4><p>${summary.manualConclusion ? escapeHtml(summary.manualConclusion).replace(/\n/g, "<br>") : "Ручной вывод пока не добавлен."}</p>${summary.nextPeriodPlanAddition ? `<p><b>Дополнение к следующему периоду:</b> ${escapeHtml(summary.nextPeriodPlanAddition)}</p>` : ""}</section>` : ""}
    </article>`;
  }

  function renderWeek() {
    const project = state.currentProject;
    const { isoWeekYear, isoWeek } = state.selectedWeek;
    const dates = weekDates(isoWeekYear, isoWeek);
    const entries = projectTaskEntries(project).filter(entry => !entry.task.parentTaskId && (visibilitySettings().cancelled || entry.task.status !== "cancelled"));
    const weekEntries = entries.filter(entry => entry.task.isoWeekYear === isoWeekYear && entry.task.isoWeek === isoWeek);
    const periodTasks = weekEntries.flatMap(entry => [entry.task, ...entry.allocation.tasks.filter(task => task.parentTaskId === entry.task.id)]);
    const progress = periodProgress(periodTasks);
    const range = `${formatDate(dateKey(dates[0]))} — ${formatDate(dateKey(dates[4]))}`;
    const dayNames = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница"];
    const withoutDate = weekEntries.filter(entry => entry.task.scheduleType === "week");
    const summary = findWeeklySummary(project, isoWeekYear, isoWeek);
    elements.mainContent.innerHTML = `
      <header class="page-header">
        <div><p class="eyebrow">${escapeHtml(project.name)}</p><h1>${isoWeek}-я неделя</h1><p>${range} · рабочая неделя с понедельника по пятницу</p></div>
        <div class="page-actions"><button class="button button-primary" data-action="generate-week-summary" type="button">${summary ? "Пересчитать итог" : "Сформировать итог"}</button><button class="button button-secondary" data-action="previous-week" type="button">← Предыдущая</button><button class="button button-soft" data-action="current-week" type="button">Текущая</button><button class="button button-secondary" data-action="next-week" type="button">Следующая →</button></div>
      </header>
      <section class="metric-grid week-metrics">
        <article class="metric-card"><span>Исходный план</span><strong>${Math.round(progress.planned)}%</strong><small>${progress.plannedCount} плановых задач</small></article>
        <article class="metric-card"><span>Фактический прогресс</span><strong>${Math.round(progress.actual)}%</strong><small>${progress.actualCount} задач вместе с Extra</small></article>
      </section>
      ${renderVisibilityPanel()}
      ${summary ? `<section class="period-summary-preview">${renderSummaryCard(summary, true)}</section>` : ""}
      <section class="week-grid">
        ${dates.map((date, index) => {
          const key = dateKey(date);
          const dayEntries = weekEntries.filter(entry => entry.task.scheduleType === "date" && entry.task.dueDate === key);
          return `<section class="day-column"><header><span>${dayNames[index]}</span><strong>${date.getUTCDate()} ${MONTHS[date.getUTCMonth()].toLocaleLowerCase("ru-RU")}</strong></header><div class="day-tasks">${dayEntries.length ? dayEntries.map((entry, taskIndex) => renderTask(entry.block, entry.goal, entry.allocation, entry.task, taskIndex, dayEntries.length)).join("") : `<p>Нет задач</p>`}</div></section>`;
        }).join("")}
      </section>
      <section class="undated-week"><header><div><p class="eyebrow">План на неделю</p><h2>Без конкретного дня</h2></div></header><div class="task-list">${withoutDate.length ? withoutDate.map((entry, index) => renderTask(entry.block, entry.goal, entry.allocation, entry.task, index, withoutDate.length)).join("") : `<p class="task-empty">Нет задач без точной даты.</p>`}</div></section>`;
  }

  function monthYearOptions() {
    const years = new Set([state.selectedMonth.year, state.currentProject.planningYear]);
    projectTaskEntries(state.currentProject).forEach(entry => years.add(Number(entry.task.year)));
    state.currentProject.blocks.forEach(block => block.goals.forEach(goal => goal.monthlyAllocations.forEach(allocation => years.add(Number(allocation.year)))));
    return [...years].sort((a, b) => a - b).map(year => `<option value="${year}" ${year === state.selectedMonth.year ? "selected" : ""}>${year}</option>`).join("");
  }

  function renderMonth() {
    const project = state.currentProject;
    const { year, month } = state.selectedMonth;
    const allEntries = projectTaskEntries(project).filter(entry => taskMatchesMonth(entry.task, year, month));
    const filtered = allEntries.filter(taskMatchesFilters);
    const parentEntries = allEntries.filter(entry => !entry.task.parentTaskId && taskMatchesFilters(entry));
    const periodTasks = parentEntries.flatMap(entry => [entry.task, ...entry.allocation.tasks.filter(task => task.parentTaskId === entry.task.id)]);
    const progress = periodProgress(periodTasks);
    const groups = new Map();
    const summary = findMonthlySummary(project, year, month);
    filtered.forEach(entry => {
      const key = `${entry.task.isoWeekYear}-${String(entry.task.isoWeek).padStart(2, "0")}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    });
    elements.mainContent.innerHTML = `
      <header class="page-header"><div><p class="eyebrow">${escapeHtml(project.name)}</p><h1>${MONTHS[month - 1]} ${year}</h1><p>Месячный план, статусы и комментарии по всем целям проекта.</p></div><div class="page-actions"><button class="button button-primary" data-action="generate-month-summary" type="button">${summary ? "Пересчитать итог" : "Сформировать итог"}</button></div></header>
      <section class="month-controls">
        <label>Год<select data-month-year>${monthYearOptions()}</select></label>
        <label>Месяц<select data-month-number>${monthOptions(month)}</select></label>
        <label class="search-field">Поиск<input data-filter-search type="search" value="${escapeHtml(state.filters.search)}" placeholder="Задача, описание, комментарий…"></label>
        <label>Статус<select data-filter-status><option value="all">Все статусы</option>${STATUSES.map(status => `<option value="${status.value}" ${state.filters.status === status.value ? "selected" : ""}>${status.label}</option>`).join("")}</select></label>
        <label>Тип<select data-filter-type><option value="all" ${state.filters.type === "all" ? "selected" : ""}>Все</option><option value="planned" ${state.filters.type === "planned" ? "selected" : ""}>Плановые</option><option value="extra" ${state.filters.type === "extra" ? "selected" : ""}>Extra</option></select></label>
        <label class="checkbox-control"><input data-filter-overdue type="checkbox" ${state.filters.overdueOnly ? "checked" : ""}> Только просроченные</label>
        <button class="button button-secondary button-small" data-action="reset-filters" type="button">Сбросить</button>
      </section>
      <section class="metric-grid week-metrics"><article class="metric-card"><span>Исходный план</span><strong>${Math.round(progress.planned)}%</strong><small>${progress.plannedCount} плановых задач</small></article><article class="metric-card"><span>Фактический прогресс</span><strong>${Math.round(progress.actual)}%</strong><small>${progress.actualCount} задач вместе с Extra</small></article></section>
      ${renderVisibilityPanel()}
      ${summary ? `<section class="period-summary-preview">${renderSummaryCard(summary, true)}</section>` : ""}
      <div class="month-results"><span>Найдено: ${filtered.length}</span>${state.filters.search ? `<small>Поиск выполняется по текущему проекту в выбранном месяце</small>` : ""}</div>
      <section class="month-groups">
        ${groups.size ? [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, entries]) => renderMonthGroup(key, entries)).join("") : `<div class="empty-inline"><div><h2>Задачи не найдены</h2><p>Измените фильтры или добавьте задачи в месячные планы.</p></div></div>`}
      </section>`;
  }

  function renderMonthGroup(key, entries) {
    const [weekYear, week] = key.split("-");
    const dates = weekDates(Number(weekYear), Number(week));
    return `<section class="month-group"><header><div><p class="eyebrow">ISO ${weekYear}</p><h2>${Number(week)}-я неделя</h2></div><span>${formatDate(dateKey(dates[0]))} — ${formatDate(dateKey(dates[4]))}</span></header><div class="month-table-wrap"><table class="month-table"><thead><tr><th>Задача</th><th>Цель</th><th>Срок</th><th>Статус</th><th>Прогресс</th><th>Комментарий</th><th>Действия</th></tr></thead><tbody>${entries.sort((a, b) => taskSortDate(a.task).localeCompare(taskSortDate(b.task))).map(renderMonthRow).join("")}</tbody></table></div></section>`;
  }

  function renderMonthRow(entry) {
    const { block, goal, allocation, task } = entry;
    const visibility = visibilitySettings();
    const latestPublic = [...task.comments].reverse().find(comment => comment.visibility === "public");
    const progress = finalTaskProgress(task, allocation.tasks);
    return `<tr class="${task.isExtra ? "row-extra" : ""} ${isTaskOverdue(task) ? "row-overdue" : ""}">
      <td data-label="Задача"><strong>${task.parentTaskId ? "↳ " : ""}${escapeHtml(task.title)}</strong>${task.isExtra ? `<span class="task-tag extra-tag">Extra</span>` : ""}${visibility.descriptions && task.description ? `<small>${escapeHtml(task.description)}</small>` : ""}</td>
      <td data-label="Цель"><span>${escapeHtml(block.name)}</span><small>${escapeHtml(goal.title)} → ${escapeHtml(allocation.title)}</small></td>
      <td data-label="Срок">${taskScheduleLabel(task)}</td>
      <td data-label="Статус"><span class="status-badge status-${task.status}">${statusLabel(task.status)}</span></td>
      <td data-label="Прогресс"><strong>${Math.round(progress)}%</strong></td>
      <td data-label="Комментарий">${latestPublic ? escapeHtml(latestPublic.text) : "—"}${visibility.links && task.url ? `<a class="task-link" href="${escapeHtml(task.url)}" target="_blank" rel="noopener noreferrer">Ссылка ↗</a>` : ""}</td>
      <td data-label="Действия"><div class="inline-actions"><button class="button button-secondary button-small" data-action="edit-task" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}" type="button">Изменить</button><button class="button button-soft button-small" data-action="add-comment" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}" type="button">Комментарий</button></div></td>
    </tr>`;
  }

  function renderSummaries() {
    const project = state.currentProject;
    const summaries = [...project.weeklySummaries, ...project.monthlySummaries].sort((a, b) => String(b.generatedAt).localeCompare(String(a.generatedAt)));
    elements.mainContent.innerHTML = `
      <header class="page-header"><div><p class="eyebrow">${escapeHtml(project.name)}</p><h1>Итоги</h1><p>Сохранённые недельные и месячные дайджесты. Устаревшие итоги можно пересчитать без потери ручных полей.</p></div></header>
      <section class="summary-list">${summaries.length ? summaries.map(summary => renderSummaryCard(summary)).join("") : `<div class="empty-inline"><div><h2>Итогов пока нет</h2><p>Откройте нужную неделю или месяц и нажмите «Сформировать итог».</p></div></div>`}</section>`;
  }

  function monthlyProjectProgress(project, year, month) {
    return progressForEntries(parentEntriesForMonth(project, year, month));
  }

  function renderDashboard() {
    const project = state.currentProject;
    const parents = allParentTasks(project);
    const statusCounts = Object.fromEntries(STATUSES.map(status => [status.value, parents.filter(task => task.status === status.value).length]));
    const overdueCount = parents.filter(task => isTaskOverdue(task)).length;
    const extraCount = parents.filter(task => task.isExtra).length;
    const currentMonth = monthlyProjectProgress(project, state.selectedMonth.year, state.selectedMonth.month);
    const goals = project.blocks.flatMap(block => block.goals.map(goal => ({ block, goal, progress: goalProgress(goal) })));
    const monthData = MONTHS.map((label, index) => ({ label, month: index + 1, ...monthlyProjectProgress(project, project.planningYear, index + 1) }));
    const latestWeek = [...project.weeklySummaries].sort((a, b) => String(b.generatedAt).localeCompare(String(a.generatedAt)))[0];
    const latestMonth = [...project.monthlySummaries].sort((a, b) => String(b.generatedAt).localeCompare(String(a.generatedAt)))[0];
    const latestComments = projectTaskEntries(project).flatMap(entry => entry.task.comments.map(comment => ({ task: entry.task, comment })))
      .sort((a, b) => String(b.comment.createdAt).localeCompare(String(a.comment.createdAt))).slice(0, 5);
    elements.mainContent.innerHTML = `
      <header class="page-header"><div><p class="eyebrow">Дашборд проекта</p><h1>${escapeHtml(project.name)}</h1><p>${escapeHtml(project.description || `Плановый горизонт до ${formatDate(project.targetEndDate)}`)}</p></div></header>
      <section class="dashboard-kpis">
        <article><span>Прогресс проекта</span><strong>${Math.round(projectProgress(project))}%</strong><small>по активным годовым целям</small></article>
        <article><span>${MONTHS[state.selectedMonth.month - 1]}: исходный план</span><strong>${Math.round(currentMonth.planned)}%</strong><small>${currentMonth.plannedCount} плановых задач</small></article>
        <article><span>${MONTHS[state.selectedMonth.month - 1]}: факт</span><strong>${Math.round(currentMonth.actual)}%</strong><small>${currentMonth.actualCount} задач всего</small></article>
        <article class="danger-kpi"><span>Просрочено</span><strong>${overdueCount}</strong><small>активных задач</small></article>
        <article><span>Extra-задачи</span><strong>${extraCount}</strong><small>за всё время</small></article>
      </section>
      <section class="status-strip">${STATUSES.map(status => `<div><span class="status-badge status-${status.value}">${status.label}</span><strong>${statusCounts[status.value]}</strong></div>`).join("")}</section>
      <section class="dashboard-grid">
        <article class="dashboard-panel"><header><div><p class="eyebrow">График 1</p><h2>Прогресс годовых целей</h2></div></header><div class="goal-chart">${goals.length ? goals.map(item => `<div class="chart-row"><div><strong>${escapeHtml(item.goal.title)}</strong><small>${escapeHtml(item.block.name)}${item.progress.completeDistribution ? "" : " · распределение не завершено"}</small></div><div class="bar-track" role="img" aria-label="${escapeHtml(item.goal.title)}: ${Math.round(item.progress.final)} процентов"><span style="width:${Math.max(0, Math.min(100, item.progress.final))}%"></span></div><b>${Math.round(item.progress.final)}%</b></div>`).join("") : `<p class="task-empty">Годовых целей пока нет.</p>`}</div></article>
        <article class="dashboard-panel"><header><div><p class="eyebrow">График 2</p><h2>Выполнение по месяцам</h2></div></header><div class="month-chart" role="img" aria-label="Процент выполнения по месяцам ${project.planningYear} года">${monthData.map(item => `<div class="month-bar"><div><span class="actual-bar" style="height:${Math.max(2, Math.min(100, item.actual))}%"></span></div><b>${Math.round(item.actual)}%</b><small>${item.label.slice(0, 3)}</small></div>`).join("")}</div></article>
      </section>
      <section class="dashboard-activity"><article><h2>Последние комментарии</h2><div>${latestComments.length ? latestComments.map(item => `<div class="activity-row"><div><strong>${escapeHtml(item.task.title)}</strong><small>${item.comment.visibility === "internal" ? "Внутренний" : "Для отчёта"}</small></div><p>${escapeHtml(item.comment.text)}</p></div>`).join("") : `<p class="task-empty">Комментариев пока нет.</p>`}</div></article><article><h2>Проблемы и риски</h2><p>${latestMonth?.problemsRisks ? escapeHtml(latestMonth.problemsRisks) : "В последнем месячном итоге проблемы и риски не заполнены."}</p></article></section>
      <section class="latest-summaries"><h2>Последние итоги</h2><div>${latestWeek ? renderSummaryCard(latestWeek, true) : `<div class="empty-inline"><p>Недельных итогов пока нет.</p></div>`}${latestMonth ? renderSummaryCard(latestMonth, true) : `<div class="empty-inline"><p>Месячных итогов пока нет.</p></div>`}</div></section>`;
  }

  function renderYear() {
    const project = state.currentProject;
    const blocks = [...project.blocks].sort((a, b) => a.sortOrder - b.sortOrder);
    const goalsCount = blocks.reduce((sum, block) => sum + block.goals.length, 0);
    const allocationsCount = blocks.reduce((sum, block) => sum + block.goals.reduce((goalSum, goal) => goalSum + goal.monthlyAllocations.length, 0), 0);
    const tasksCount = allParentTasks(project).length;
    const totalProgress = projectProgress(project);
    const projectDescription = visibilitySettings().descriptions && project.description ? `<p>${escapeHtml(project.description)}</p>` : `<p>Плановый горизонт до ${formatDate(project.targetEndDate)}.</p>`;

    elements.mainContent.innerHTML = `
      <header class="page-header">
        <div>
          <p class="eyebrow">${project.planningYear} · до ${formatDate(project.targetEndDate)}</p>
          <h1>${escapeHtml(project.name)}</h1>
          ${projectDescription}
        </div>
        <div class="page-actions">
          <button class="button button-secondary" type="button" data-action="edit-project">Настроить проект</button>
          <button class="button button-primary" type="button" data-action="create-block">+ Добавить блок</button>
        </div>
      </header>

      <section class="metric-grid" aria-label="Сводка годового плана">
        <article class="metric-card"><span>Прогресс проекта</span><strong>${Math.round(totalProgress)}%</strong><small>по активным годовым целям</small></article>
        <article class="metric-card"><span>Блоки целей</span><strong>${blocks.length}</strong><small>тематических направлений</small></article>
        <article class="metric-card"><span>Годовые цели</span><strong>${goalsCount}</strong><small>самостоятельных целей</small></article>
        <article class="metric-card"><span>Задачи</span><strong>${tasksCount}</strong><small>в ${allocationsCount} месячных планах</small></article>
      </section>

      ${renderVisibilityPanel()}

      <section class="goal-blocks" aria-label="Блоки годовых целей">
        ${blocks.length ? blocks.map((block, index) => renderBlock(block, index, blocks.length)).join("") : `
          <div class="empty-inline">
            <div>
              <h2>Пока нет блоков целей</h2>
              <p>Создайте первое направление — например, «Финансы» или «Операционная работа».</p>
              <button class="button button-primary" type="button" data-action="create-block">Добавить блок</button>
            </div>
          </div>`}
      </section>`;
  }

  function renderBlock(block, index, total) {
    return `
      <article class="block-card" data-block-id="${block.id}">
        <header class="block-header">
          <div class="block-title-row">
            <span class="order-badge">${index + 1}</span>
            <div>
              <h2>${escapeHtml(block.name)}</h2>
              ${visibilitySettings().descriptions && block.description ? `<p>${escapeHtml(block.description)}</p>` : ""}
              <span class="block-progress">Прогресс блока: ${Math.round(blockProgress(block))}%</span>
            </div>
          </div>
          <div class="card-actions">
            <button class="icon-button" type="button" data-action="move-block-up" data-block-id="${block.id}" aria-label="Переместить блок выше" title="Выше" ${index === 0 ? "disabled" : ""}>↑</button>
            <button class="icon-button" type="button" data-action="move-block-down" data-block-id="${block.id}" aria-label="Переместить блок ниже" title="Ниже" ${index === total - 1 ? "disabled" : ""}>↓</button>
            <button class="button button-secondary button-small" type="button" data-action="edit-block" data-block-id="${block.id}">Изменить</button>
            <button class="icon-button danger-ghost" type="button" data-action="delete-block" data-block-id="${block.id}" aria-label="Удалить блок" title="Удалить">⌫</button>
          </div>
        </header>
        <div class="goals-list">
          ${block.goals.length ? block.goals.map(goal => renderGoal(block, goal)).join("") : `
            <div class="empty-inline">
              <div>
                <p>В этом блоке пока нет годовых целей.</p>
                <button class="button button-soft button-small" type="button" data-action="create-goal" data-block-id="${block.id}">+ Добавить годовую цель</button>
              </div>
            </div>`}
          ${block.goals.length ? `<button class="button button-soft button-small" type="button" data-action="create-goal" data-block-id="${block.id}">+ Добавить годовую цель</button>` : ""}
        </div>
      </article>`;
  }

  function renderGoal(block, goal) {
    const progress = goalProgress(goal);
    const totalWeight = progress.totalWeight;
    const allocationClass = totalWeight === 100 ? "good" : "draft";
    const allocationText = totalWeight === 100 ? "Распределено 100%" : `Черновик · распределено ${totalWeight}%`;
    return `
      <article class="goal-card" data-goal-id="${goal.id}">
        <div class="goal-topline">
          <div>
            <h3>${escapeHtml(goal.title)}</h3>
            ${visibilitySettings().descriptions && goal.description ? `<p>${escapeHtml(goal.description)}</p>` : ""}
          </div>
          <div class="card-actions">
            <button class="button button-secondary button-small" type="button" data-action="edit-goal" data-block-id="${block.id}" data-goal-id="${goal.id}">Изменить</button>
            <button class="icon-button danger-ghost" type="button" data-action="delete-goal" data-block-id="${block.id}" data-goal-id="${goal.id}" aria-label="Удалить цель" title="Удалить">⌫</button>
          </div>
        </div>
        <div class="goal-meta">
          <span class="status-badge status-${goal.status}">${statusLabel(goal.status)}</span>
          <span class="allocation-state ${allocationClass}">${allocationText}</span>
          <span class="allocation-state good">Итог ${Math.round(progress.final)}%</span>
          ${goal.manualProgressEnabled ? `<span class="allocation-state draft">Автоматически ${Math.round(progress.automatic)}%</span>` : ""}
        </div>
        <div class="allocations task-allocations">${goal.monthlyAllocations.map(allocation => renderAllocation(block, goal, allocation)).join("")}</div>
        <div class="inline-actions" style="margin-top: 14px">
          <button class="button button-soft button-small" type="button" data-action="create-allocation" data-block-id="${block.id}" data-goal-id="${goal.id}" ${totalWeight >= 100 ? "disabled" : ""}>+ Добавить месяц</button>
        </div>
      </article>`;
  }

  function renderAllocation(block, goal, allocation) {
    const progress = allocationProgress(allocation);
    const parents = sortedParentTasks(allocation);
    return `
      <section class="allocation-card allocation-expanded" data-allocation-id="${allocation.id}">
        <header class="allocation-header">
          <div>
            <strong>${escapeHtml(allocation.title)}</strong>
            <small>${MONTHS[allocation.month - 1]} ${allocation.year} · вклад ${allocation.plannedWeight}%</small>
          </div>
          <div class="inline-actions">
            <span class="progress-pair"><b>${Math.round(progress.planned)}%</b> план · <b>${Math.round(progress.actual)}%</b> факт</span>
            <button class="icon-button" type="button" data-action="edit-allocation" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" aria-label="Изменить месячный план">✎</button>
            <button class="icon-button danger-ghost" type="button" data-action="delete-allocation" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" aria-label="Удалить месячный план">⌫</button>
          </div>
        </header>
        <div class="allocation-toolbar">
          <div class="inline-actions">
            <button class="button button-primary button-small" type="button" data-action="create-task" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}">+ Задача</button>
            <button class="button button-soft button-small" type="button" data-action="create-extra-task" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}">+ Extra</button>
          </div>
          <label class="sort-control">Сортировка
            <select data-task-sort data-allocation-id="${allocation.id}">
              ${[["manual","Вручную"],["due","По сроку"],["status","По статусу"],["progress","По прогрессу"],["title","По названию"]].map(([value,label]) => `<option value="${value}" ${state.taskSort.get(allocation.id) === value ? "selected" : ""}>${label}</option>`).join("")}
            </select>
          </label>
        </div>
        <div class="task-list">
          ${parents.length ? parents.map((task, index) => renderTask(block, goal, allocation, task, index, parents.length)).join("") : `<p class="task-empty">Задач пока нет.</p>`}
        </div>
      </section>`;
  }

  function sortedParentTasks(allocation) {
    const tasks = allocation.tasks.filter(task => !task.parentTaskId && (visibilitySettings().cancelled || task.status !== "cancelled"));
    const sort = state.taskSort.get(allocation.id) || "manual";
    const statusOrder = { "in-progress": 0, moved: 1, "not-started": 2, done: 3, cancelled: 4 };
    return [...tasks].sort((a, b) => {
      if (sort === "due") return taskSortDate(a).localeCompare(taskSortDate(b));
      if (sort === "status") return statusOrder[a.status] - statusOrder[b.status];
      if (sort === "progress") return finalTaskProgress(b, allocation.tasks) - finalTaskProgress(a, allocation.tasks);
      if (sort === "title") return a.title.localeCompare(b.title, "ru");
      return a.sortOrder - b.sortOrder;
    });
  }

  function taskSortDate(task) {
    if (task.scheduleType === "date") return task.dueDate;
    return isoWeekStart(task.isoWeekYear, task.isoWeek).toISOString().slice(0, 10);
  }

  function taskScheduleLabel(task) {
    return task.scheduleType === "date" ? formatDate(task.dueDate) : `${task.isoWeek}-я неделя · ${MONTHS[task.month - 1]}`;
  }

  function renderTask(block, goal, allocation, task, index, total, isChild = false) {
    const visibility = visibilitySettings();
    const children = allocation.tasks.filter(item => item.parentTaskId === task.id && (visibility.cancelled || item.status !== "cancelled"));
    const autoProgress = automaticTaskProgress(task, allocation.tasks);
    const finalProgress = finalTaskProgress(task, allocation.tasks);
    const visibleComments = task.comments.filter(comment => visibility.internalComments || comment.visibility !== "internal");
    const latest = visibleComments[visibleComments.length - 1];
    const overdue = isTaskOverdue(task);
    return `
      <article class="task-card ${task.isExtra ? "extra" : ""} ${isChild ? "subtask" : ""} ${overdue ? "overdue" : ""}" data-task-id="${task.id}">
        <div class="task-main">
          <div class="task-heading">
            <div>
              <div class="task-labels">
                ${task.isExtra ? `<span class="task-tag extra-tag">Extra</span>` : ""}
                ${isChild ? `<span class="task-tag">Подзадача</span>` : ""}
                ${overdue ? `<span class="task-tag overdue-tag">Просрочено</span>` : ""}
              </div>
              <h4>${escapeHtml(task.title)}</h4>
              <p class="task-meta">${taskScheduleLabel(task)} · ${statusLabel(task.status)}</p>
            </div>
            <div class="task-progress"><strong>${Math.round(finalProgress)}%</strong>${task.manualProgressEnabled ? `<small>авто ${Math.round(autoProgress)}%</small>` : ""}</div>
          </div>
          ${visibility.descriptions && task.description ? `<p class="task-description">${escapeHtml(task.description)}</p>` : ""}
          ${task.nonCompletionReason ? `<p class="task-reason"><b>Причина:</b> ${escapeHtml(task.nonCompletionReason)}</p>` : ""}
          ${visibility.links && task.url ? `<a class="task-link" href="${escapeHtml(task.url)}" target="_blank" rel="noopener noreferrer">Открыть ссылку ↗</a>` : ""}
          ${latest ? `<div class="latest-comment ${latest.visibility === "internal" ? "internal" : ""}"><span>${latest.visibility === "internal" ? "Внутренний" : "Комментарий"}</span>${escapeHtml(latest.text)}</div>` : ""}
          ${visibility.history && visibleComments.length > 1 ? `<details class="comment-history"><summary>Показать историю (${visibleComments.length - 1})</summary>${visibleComments.slice(0, -1).map(comment => renderComment(task, comment, block, goal, allocation)).join("")}</details>` : ""}
          ${latest ? renderCommentControls(task, latest, block, goal, allocation) : ""}
        </div>
        <div class="quick-controls" aria-label="Быстрое обновление задачи">
          <label>Статус<select data-quick-status data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}">${statusOptions(task.status)}</select></label>
          <label>Выполнение<input data-quick-progress data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}" type="number" min="0" max="100" value="${Math.round(task.progress)}" ${activeSubtasks(task, allocation.tasks).length ? "disabled title=\"Рассчитывается по подзадачам\"" : ""}></label>
        </div>
        <div class="task-actions">
          ${!isChild && state.taskSort.get(allocation.id) !== "manual" ? "" : `<button class="mini-icon" type="button" data-action="move-task-up" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}" aria-label="Выше" ${index === 0 ? "disabled" : ""}>↑</button><button class="mini-icon" type="button" data-action="move-task-down" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}" aria-label="Ниже" ${index === total - 1 ? "disabled" : ""}>↓</button>`}
          <button class="button button-secondary button-small" type="button" data-action="edit-task" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}">Изменить</button>
          ${!isChild ? `<button class="button button-secondary button-small" type="button" data-action="create-subtask" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}">+ Подзадача</button><button class="button button-secondary button-small" type="button" data-action="duplicate-task" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}">Копия</button><button class="button button-secondary button-small" type="button" data-action="move-task" data-task-id="${task.id}">Перенести</button>` : ""}
          <button class="button button-soft button-small" type="button" data-action="add-comment" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}">Комментарий</button>
          <button class="mini-icon danger-ghost" type="button" data-action="delete-task" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}" aria-label="Удалить задачу">⌫</button>
        </div>
        ${children.length ? `<div class="subtask-list">${children.map((child, childIndex) => renderTask(block, goal, allocation, child, childIndex, children.length, true)).join("")}</div>` : ""}
      </article>`;
  }

  function renderComment(task, comment, block, goal, allocation) {
    return `<div class="history-comment ${comment.visibility === "internal" ? "internal" : ""} ${comment.excludedFromReport ? "excluded" : ""}"><time>${new Date(comment.createdAt).toLocaleString("ru-RU")}</time><p>${escapeHtml(comment.text)}</p>${renderCommentControls(task, comment, block, goal, allocation)}</div>`;
  }

  function renderCommentControls(task, comment, block, goal, allocation) {
    if (comment.visibility !== "public") return "";
    return `<button class="comment-toggle" type="button" data-action="toggle-comment-report" data-block-id="${block.id}" data-goal-id="${goal.id}" data-allocation-id="${allocation.id}" data-task-id="${task.id}" data-comment-id="${comment.id}">${comment.excludedFromReport ? "Вернуть в отчёт" : "Не включать в отчёт"}</button>`;
  }

  function formatDate(value) {
    if (!value) return "—";
    const [year, month, day] = value.split("-");
    return `${day}.${month}.${year}`;
  }

  function renderFatal(error) {
    elements.mainContent.innerHTML = `
      <section class="error-state">
        <div>
          <p class="eyebrow">Ошибка данных</p>
          <h1>Планировщик не удалось открыть</h1>
          <p>${escapeHtml(error.message || "Неизвестная ошибка")}</p>
          <p>Исходные данные не перезаписаны. Исправьте или восстановите хранилище перед продолжением.</p>
        </div>
      </section>`;
    elements.projectSelect.disabled = true;
    setProjectControlsEnabled(false);
  }

  function render() {
    populateProjectSelect();
    updateNavigation();
    if (!state.currentProject) renderEmptyApp();
    else if (state.currentView === "week") renderWeek();
    else if (state.currentView === "year") renderYear();
    else if (state.currentView === "month") renderMonth();
    else if (state.currentView === "summaries") renderSummaries();
    else if (state.currentView === "dashboard") renderDashboard();
    else renderPlaceholder();
  }

  function renderMoveFields(projectId, selectedAllocationId = "") {
    const projects = state.meta.projectIds.map(id => {
      try { return storage.loadProject(id); } catch (_) { return null; }
    }).filter(Boolean);
    const targetProject = projects.find(project => project.id === projectId) || projects[0];
    const allocations = targetProject ? targetProject.blocks.flatMap(block => block.goals.flatMap(goal => goal.monthlyAllocations.map(allocation => ({ block, goal, allocation })))) : [];
    return `
      <div class="field"><label for="field-move-project">Целевой проект</label><select id="field-move-project" name="targetProjectId">${projects.map(project => `<option value="${project.id}" ${project.id === targetProject?.id ? "selected" : ""}>${escapeHtml(project.name)}</option>`).join("")}</select></div>
      <div class="field"><label for="field-move-allocation">Блок → цель → месячный план</label><select id="field-move-allocation" name="targetAllocationId" ${allocations.length ? "" : "disabled"}>${allocations.map(item => `<option value="${item.allocation.id}" ${item.allocation.id === selectedAllocationId ? "selected" : ""}>${escapeHtml(item.block.name)} → ${escapeHtml(item.goal.title)} → ${escapeHtml(item.allocation.title)}</option>`).join("")}</select>${allocations.length ? "" : `<span class="field-error">В этом проекте нет месячных планов.</span>`}</div>
      <p class="field-hint">ID, прогресс, подзадачи и комментарии сохранятся. Старый срок останется без изменений.</p>`;
  }

  function findSummaryById(type, id) {
    const collection = type === "week" ? state.currentProject.weeklySummaries : state.currentProject.monthlySummaries;
    return collection.find(summary => summary.id === id) || null;
  }

  function openForm(type, mode = "create", ids = {}) {
    const isEdit = mode === "edit";
    state.formContext = { type, mode, ids };
    clearFieldErrors();

    if (type === "project") {
      const project = isEdit ? state.currentProject : { name: "", description: "", planningYear: new Date().getFullYear(), targetEndDate: DEFAULT_END_DATE };
      elements.formDialogEyebrow.textContent = "Проект";
      elements.formDialogTitle.textContent = isEdit ? "Настроить проект" : "Новый проект";
      elements.formFields.innerHTML = `
        <div class="field-grid">
          <div class="field field-full"><label for="field-name">Название *</label><input id="field-name" name="name" maxlength="120" value="${escapeHtml(project.name)}" required>${fieldError("name")}</div>
          <div class="field field-full"><label for="field-description">Описание</label><textarea id="field-description" name="description" maxlength="2000">${escapeHtml(project.description)}</textarea>${fieldError("description")}</div>
          <div class="field"><label for="field-year">Плановый год *</label><input id="field-year" name="planningYear" type="number" min="2000" max="2100" value="${project.planningYear}" required>${fieldError("planningYear")}</div>
          <div class="field"><label for="field-end-date">Целевая дата *</label><input id="field-end-date" name="targetEndDate" type="date" value="${project.targetEndDate}" required>${fieldError("targetEndDate")}</div>
        </div>`;
    }

    if (type === "block") {
      const block = isEdit ? findBlock(ids.blockId) : { name: "", description: "" };
      elements.formDialogEyebrow.textContent = "Блок годовых целей";
      elements.formDialogTitle.textContent = isEdit ? "Изменить блок" : "Новый блок";
      elements.formFields.innerHTML = `
        <div class="field"><label for="field-block-name">Название *</label><input id="field-block-name" name="name" maxlength="120" value="${escapeHtml(block.name)}" required>${fieldError("name")}</div>
        <div class="field"><label for="field-block-description">Описание</label><textarea id="field-block-description" name="description" maxlength="1000">${escapeHtml(block.description)}</textarea>${fieldError("description")}</div>`;
    }

    if (type === "goal") {
      const goal = isEdit ? findGoal(ids.blockId, ids.goalId) : { title: "", description: "", status: "not-started", manualProgressEnabled: false, manualProgress: 0 };
      elements.formDialogEyebrow.textContent = "Годовая цель";
      elements.formDialogTitle.textContent = isEdit ? "Изменить цель" : "Новая годовая цель";
      elements.formFields.innerHTML = `
        <div class="field-grid">
          <div class="field field-full"><label for="field-goal-title">Название *</label><input id="field-goal-title" name="title" maxlength="200" value="${escapeHtml(goal.title)}" required>${fieldError("title")}</div>
          <div class="field field-full"><label for="field-goal-description">Описание</label><textarea id="field-goal-description" name="description" maxlength="3000">${escapeHtml(goal.description)}</textarea>${fieldError("description")}</div>
          <div class="field"><label for="field-goal-status">Статус</label><select id="field-goal-status" name="status">${statusOptions(goal.status)}</select>${fieldError("status")}</div>
          <div class="field"><span class="field-label">Прогресс</span><label class="checkbox-field"><input name="manualProgressEnabled" type="checkbox" ${goal.manualProgressEnabled ? "checked" : ""}> Использовать ручную корректировку</label></div>
          <div class="field field-full" data-manual-progress-field ${goal.manualProgressEnabled ? "" : "hidden"}><label for="field-manual-progress">Итоговый процент</label><input id="field-manual-progress" name="manualProgress" type="number" min="0" max="100" value="${goal.manualProgress ?? 0}">${fieldError("manualProgress")}</div>
        </div>`;
    }

    if (type === "allocation") {
      const goal = findGoal(ids.blockId, ids.goalId);
      const allocation = isEdit ? findAllocation(ids.blockId, ids.goalId, ids.allocationId) : {
        title: "", description: "", year: state.currentProject.planningYear, month: 1, plannedWeight: Math.min(100, 100 - goal.monthlyAllocations.reduce((sum, item) => sum + Number(item.plannedWeight), 0))
      };
      elements.formDialogEyebrow.textContent = `Месячный план · ${goal.title}`;
      elements.formDialogTitle.textContent = isEdit ? "Изменить месяц" : "Добавить месяц";
      elements.formFields.innerHTML = `
        <div class="field-grid">
          <div class="field field-full"><label for="field-allocation-title">Название плана *</label><input id="field-allocation-title" name="title" maxlength="200" value="${escapeHtml(allocation.title)}" required>${fieldError("title")}</div>
          <div class="field"><label for="field-allocation-year">Год *</label><input id="field-allocation-year" name="year" type="number" min="2000" max="2100" value="${allocation.year}" required>${fieldError("year")}</div>
          <div class="field"><label for="field-allocation-month">Месяц *</label><select id="field-allocation-month" name="month">${monthOptions(allocation.month)}</select>${fieldError("month")}</div>
          <div class="field"><label for="field-allocation-weight">Вклад в годовую цель, % *</label><input id="field-allocation-weight" name="plannedWeight" type="number" min="1" max="100" step="1" value="${allocation.plannedWeight}" required>${fieldError("plannedWeight")}</div>
          <div class="field field-full"><label for="field-allocation-description">Описание</label><textarea id="field-allocation-description" name="description" maxlength="2000">${escapeHtml(allocation.description)}</textarea></div>
        </div>`;
    }

    if (type === "task") {
      const allocation = findAllocation(ids.blockId, ids.goalId, ids.allocationId);
      const parent = ids.parentTaskId ? allocation.tasks.find(item => item.id === ids.parentTaskId) : null;
      const existing = isEdit ? allocation.tasks.find(item => item.id === ids.taskId) : null;
      const defaultDate = nextWorkingDate();
      const defaultIso = isoWeekParts(firstWorkingDateOfMonth(allocation.year, allocation.month));
      const task = existing || {
        title: "", description: "", status: "not-started", progress: 0,
        manualProgressEnabled: false, manualProgress: 0, scheduleType: "date", dueDate: defaultDate,
        year: allocation.year, month: allocation.month, isoWeekYear: defaultIso.isoWeekYear, isoWeek: defaultIso.isoWeek,
        url: "", nonCompletionReason: "", isExtra: parent ? parent.isExtra : Boolean(ids.isExtra)
      };
      elements.formDialogEyebrow.textContent = parent ? `Подзадача · ${parent.title}` : (task.isExtra ? "Extra-задача" : "Задача");
      elements.formDialogTitle.textContent = isEdit ? "Изменить задачу" : (parent ? "Новая подзадача" : "Новая задача");
      elements.formFields.innerHTML = `
        <div class="field-grid">
          <div class="field field-full"><label for="field-task-title">Название *</label><input id="field-task-title" name="title" maxlength="200" value="${escapeHtml(task.title)}" required>${fieldError("title")}</div>
          <div class="field field-full"><label for="field-task-description">Описание</label><textarea id="field-task-description" name="description" maxlength="5000">${escapeHtml(task.description)}</textarea>${fieldError("description")}</div>
          <div class="field"><label for="field-task-status">Статус</label><select id="field-task-status" name="status">${statusOptions(task.status)}</select>${fieldError("status")}</div>
          <div class="field"><label for="field-task-progress">Выполнение, %</label><input id="field-task-progress" name="progress" type="number" min="0" max="100" value="${task.progress}" required>${fieldError("progress")}</div>
          <div class="field field-full"><span class="field-label">Срок</span><div class="segmented"><label><input type="radio" name="scheduleType" value="date" ${task.scheduleType === "date" ? "checked" : ""}> Точная дата</label><label><input type="radio" name="scheduleType" value="week" ${task.scheduleType === "week" ? "checked" : ""}> Месяц и неделя</label></div>${fieldError("scheduleType")}</div>
          <div class="field field-full" data-schedule-date ${task.scheduleType === "date" ? "" : "hidden"}><label for="field-task-date">Рабочая дата *</label><input id="field-task-date" name="dueDate" type="date" value="${task.dueDate || defaultDate}">${fieldError("dueDate")}</div>
          <div class="field-grid field-full" data-schedule-week ${task.scheduleType === "week" ? "" : "hidden"}>
            <div class="field"><label for="field-task-year">Плановый год</label><input id="field-task-year" name="year" type="number" min="2000" max="2100" value="${task.year}"></div>
            <div class="field"><label for="field-task-month">Месяц</label><select id="field-task-month" name="month">${monthOptions(task.month)}</select></div>
            <div class="field"><label for="field-task-iso-year">Год ISO-недели</label><input id="field-task-iso-year" name="isoWeekYear" type="number" min="2000" max="2100" value="${task.isoWeekYear}"></div>
            <div class="field"><label for="field-task-week">Номер ISO-недели</label><input id="field-task-week" name="isoWeek" type="number" min="1" max="53" value="${task.isoWeek}">${fieldError("isoWeek")}</div>
          </div>
          <div class="field field-full"><label for="field-task-url">Ссылка</label><input id="field-task-url" name="url" type="text" value="${escapeHtml(task.url)}" placeholder="example.com или https://…">${fieldError("url")}</div>
          <div class="field field-full"><label for="field-task-reason">Причина невыполнения</label><textarea id="field-task-reason" name="nonCompletionReason" maxlength="3000">${escapeHtml(task.nonCompletionReason)}</textarea><span class="field-hint">Обязательно для перенесённых и отменённых задач.</span>${fieldError("nonCompletionReason")}</div>
          <div class="field field-full"><label class="checkbox-field"><input name="manualProgressEnabled" type="checkbox" ${task.manualProgressEnabled ? "checked" : ""}> Использовать ручную корректировку прогресса</label></div>
          <div class="field field-full" data-manual-progress-field ${task.manualProgressEnabled ? "" : "hidden"}><label for="field-task-manual">Итоговый процент</label><input id="field-task-manual" name="manualProgress" type="number" min="0" max="100" value="${task.manualProgress ?? 0}">${fieldError("manualProgress")}</div>
          ${parent ? `<input type="hidden" name="isExtra" value="${parent.isExtra ? "on" : ""}">` : `<div class="field field-full"><label class="checkbox-field"><input name="isExtra" type="checkbox" ${task.isExtra ? "checked" : ""}> Extra-задача — не входила в исходный план</label></div>`}
        </div>`;
    }

    if (type === "comment") {
      const task = findTask(ids.blockId, ids.goalId, ids.allocationId, ids.taskId);
      elements.formDialogEyebrow.textContent = `Комментарий · ${task.title}`;
      elements.formDialogTitle.textContent = "Новый комментарий";
      elements.formFields.innerHTML = `
        <div class="field"><label for="field-comment-text">Комментарий *</label><textarea id="field-comment-text" name="text" maxlength="3000" required></textarea>${fieldError("text")}</div>
        <div class="field"><label for="field-comment-visibility">Видимость</label><select id="field-comment-visibility" name="visibility"><option value="public">Для отчёта</option><option value="internal">Внутренний</option></select>${fieldError("visibility")}</div>`;
    }

    if (type === "move-task") {
      const location = findTaskLocation(state.currentProject, ids.taskId);
      elements.formDialogEyebrow.textContent = `Перенос · ${location.task.title}`;
      elements.formDialogTitle.textContent = "Перенести задачу";
      elements.formFields.innerHTML = renderMoveFields(state.currentProject.id, location.allocation.id);
    }

    if (type === "summary") {
      const summary = findSummaryById(ids.summaryType, ids.summaryId);
      const sections = summary.generatedContent.displaySections;
      elements.formDialogEyebrow.textContent = summary.periodType === "week" ? "Недельный итог" : "Месячный итог";
      elements.formDialogTitle.textContent = summaryPeriodLabel(summary);
      const sectionFields = summary.periodType === "week" ? [
        ["completedPlanned", "Выполнено по плану"], ["completedExtra", "Выполнено Extra"], ["inProgress", "В работе"], ["problems", "Отклонения и причины"], ["nextPlan", "Автоматический план следующей недели"]
      ] : [
        ["completedPlanned", "Выполнено по плану"], ["completedExtra", "Выполнено Extra"], ["unfinished", "Незавершённое и причины"], ["nextPlan", "Автоматический план следующего месяца"]
      ];
      elements.formFields.innerHTML = `
        <p class="form-note">Автоматические разделы можно отредактировать. При следующем пересчёте они будут сформированы заново; ручные поля сохранятся.</p>
        ${sectionFields.map(([key, label]) => `<div class="field"><label for="summary-${key}">${label}</label><textarea id="summary-${key}" name="section_${key}" maxlength="10000">${escapeHtml(sections[key])}</textarea></div>`).join("")}
        ${summary.periodType === "month" ? `<div class="field"><label for="summary-achievements">Основные достижения</label><textarea id="summary-achievements" name="achievements" maxlength="5000">${escapeHtml(summary.achievements)}</textarea></div><div class="field"><label for="summary-risks">Проблемы и риски</label><textarea id="summary-risks" name="problemsRisks" maxlength="5000">${escapeHtml(summary.problemsRisks)}</textarea></div>` : ""}
        <div class="field"><label for="summary-addition">Дополнение к плану следующего периода</label><textarea id="summary-addition" name="nextPeriodPlanAddition" maxlength="5000">${escapeHtml(summary.nextPeriodPlanAddition)}</textarea></div>
        <div class="field"><label for="summary-conclusion">Ручной вывод</label><textarea id="summary-conclusion" name="manualConclusion" maxlength="5000">${escapeHtml(summary.manualConclusion)}</textarea></div>`;
    }

    if (type === "import") {
      const payload = state.pendingImport;
      elements.formDialogEyebrow.textContent = "Импорт данных";
      elements.formDialogTitle.textContent = payload.type === "full" ? "Восстановить полный бэкап" : `Импортировать «${payload.project.name}»`;
      elements.formFields.innerHTML = payload.type === "project" ? `
        <p class="form-note">Файл проверен. Выберите безопасный режим импорта.</p>
        <div class="field"><span class="field-label">Действие</span><div class="segmented"><label><input type="radio" name="importMode" value="new" checked> Как новый проект</label><label><input type="radio" name="importMode" value="replace"> Заменить существующий</label></div></div>
        <div class="field"><label for="import-target">Целевой проект для замены</label><select id="import-target" name="targetProjectId">${state.meta.projectIds.map(id => { const project = storage.loadProject(id); return `<option value="${id}" ${id === state.currentProject?.id ? "selected" : ""}>${escapeHtml(project.name)}</option>`; }).join("")}</select><span class="field-hint">Используется только в режиме замены.</span></div>` : `
        <p class="form-note">Бэкап содержит ${payload.projects.length} проектов. Все текущие проекты и настройки будут полностью заменены.</p>
        <div class="field"><label for="restore-confirm">Введите ВОССТАНОВИТЬ *</label><input id="restore-confirm" name="restoreConfirmation" autocomplete="off">${fieldError("restoreConfirmation")}</div>`;
    }

    if (type === "print") {
      const author = state.meta.settings.printAuthor || "";
      elements.formDialogEyebrow.textContent = "Отчёт руководителю";
      elements.formDialogTitle.textContent = "Настройки PDF";
      const checks = [
        ["includeTitle", "Титульная страница", true], ["includeGeneral", "Общие показатели", true],
        ["includeGoals", "Прогресс годовых целей", true], ["includeCharts", "Графики", true],
        ["includeSummaries", "Итоги периода", true], ["includeTasks", "Детальный список задач", true],
        ["includeComments", "Публичные комментарии", true], ["includeExtra", "Extra-задачи", true],
        ["includeLinks", "Ссылки", true], ["includeDescriptions", "Описания", true],
        ["includeCancelled", "Отменённые задачи", true], ["fullCommentHistory", "Вся разрешённая история комментариев", false]
      ];
      elements.formFields.innerHTML = `
        <div class="field-grid">
          <div class="field"><label for="print-period">Период</label><select id="print-period" name="periodType"><option value="week">Неделя</option><option value="month" selected>Месяц</option><option value="quarter">Квартал</option><option value="year">Год</option></select></div>
          <div class="field"><label for="print-author">Автор *</label><input id="print-author" name="author" maxlength="120" value="${escapeHtml(author)}">${fieldError("author")}</div>
          <div class="field"><label for="print-year">Год</label><input id="print-year" name="year" type="number" min="2000" max="2100" value="${state.selectedMonth.year}"></div>
          <div class="field"><label for="print-month">Месяц</label><select id="print-month" name="month">${monthOptions(state.selectedMonth.month)}</select></div>
          <div class="field"><label for="print-quarter">Квартал</label><select id="print-quarter" name="quarter"><option value="1">I квартал</option><option value="2">II квартал</option><option value="3">III квартал</option><option value="4">IV квартал</option></select></div>
          <div class="field"><label for="print-week-year">Год ISO-недели</label><input id="print-week-year" name="isoWeekYear" type="number" min="2000" max="2100" value="${state.selectedWeek.isoWeekYear}"></div>
          <div class="field"><label for="print-week">Номер ISO-недели</label><input id="print-week" name="isoWeek" type="number" min="1" max="53" value="${state.selectedWeek.isoWeek}"></div>
          <div class="field field-full"><span class="field-label">Разделы отчёта</span><div class="print-checks">${checks.map(([name, label, checked]) => `<label class="checkbox-field"><input type="checkbox" name="${name}" ${checked ? "checked" : ""}> ${label}</label>`).join("")}</div></div>
        </div>`;
    }

    elements.formSubmit.textContent = isEdit ? "Сохранить изменения" : "Создать";
    if (type === "comment") elements.formSubmit.textContent = "Добавить комментарий";
    if (type === "move-task") elements.formSubmit.textContent = "Перенести";
    if (type === "summary") elements.formSubmit.textContent = "Сохранить итог";
    if (type === "import") elements.formSubmit.textContent = state.pendingImport.type === "full" ? "Восстановить" : "Импортировать";
    if (type === "print") elements.formSubmit.textContent = "Открыть предпросмотр";
    elements.formDialog.showModal();
    requestAnimationFrame(() => elements.formFields.querySelector("input, select, textarea")?.focus());
  }

  function closeForm() {
    elements.formDialog.close();
    state.formContext = null;
  }

  function formDataObject() {
    const data = Object.fromEntries(new FormData(elements.entityForm).entries());
    data.manualProgressEnabled = elements.entityForm.elements.namedItem("manualProgressEnabled")?.checked || false;
    data.isExtra = elements.entityForm.elements.namedItem("isExtra")?.checked || data.isExtra === "on";
    return data;
  }

  function submitProject(data, mode) {
    const errors = validateProjectInput(data);
    if (hasErrors(errors)) return;
    if (mode === "create") {
      const project = createProject(data);
      const nextMeta = deepClone(state.meta);
      nextMeta.projectIds.push(project.id);
      nextMeta.lastOpenedProjectId = project.id;
      nextMeta.lastOpenedView = "week";
      try {
        storage.addProject(project, nextMeta);
        state.meta = nextMeta;
        state.currentProject = project;
        state.currentView = "week";
        closeForm();
        updateStorageIndicator();
        render();
        showToast("Проект создан");
      } catch (error) {
        showToast(error.message, "error", 6000);
      }
      return;
    }
    Object.assign(state.currentProject, {
      name: normalizeText(data.name),
      description: normalizeText(data.description),
      planningYear: Number(data.planningYear),
      targetEndDate: data.targetEndDate
    });
    closeForm();
    saveCurrentProject("Проект обновлён");
  }

  function submitBlock(data, context) {
    const errors = validateBlockInput(data);
    if (hasErrors(errors)) return;
    if (context.mode === "create") {
      state.currentProject.blocks.push(createBlock(data, state.currentProject.blocks.length));
    } else {
      const block = findBlock(context.ids.blockId);
      block.name = normalizeText(data.name);
      block.description = normalizeText(data.description);
      touch(block);
    }
    closeForm();
    saveCurrentProject(context.mode === "create" ? "Блок создан" : "Блок обновлён");
  }

  function submitGoal(data, context) {
    const errors = validateGoalInput(data);
    if (hasErrors(errors)) return;
    const block = findBlock(context.ids.blockId);
    if (context.mode === "create") {
      block.goals.push(createGoal(data, block.id));
    } else {
      const goal = findGoal(block.id, context.ids.goalId);
      Object.assign(goal, {
        title: normalizeText(data.title),
        description: normalizeText(data.description),
        status: data.status,
        manualProgressEnabled: Boolean(data.manualProgressEnabled),
        manualProgress: data.manualProgressEnabled ? Number(data.manualProgress) : null
      });
      touch(goal);
    }
    touch(block);
    closeForm();
    saveCurrentProject(context.mode === "create" ? "Годовая цель создана" : "Цель обновлена");
  }

  function submitAllocation(data, context) {
    const goal = findGoal(context.ids.blockId, context.ids.goalId);
    const errors = validateAllocationInput(data, goal, context.mode === "edit" ? context.ids.allocationId : null);
    if (hasErrors(errors)) return;
    if (context.mode === "create") {
      goal.monthlyAllocations.push(createAllocation(data, goal.id));
    } else {
      const allocation = findAllocation(context.ids.blockId, context.ids.goalId, context.ids.allocationId);
      Object.assign(allocation, {
        title: normalizeText(data.title),
        description: normalizeText(data.description),
        year: Number(data.year),
        month: Number(data.month),
        plannedWeight: Number(data.plannedWeight)
      });
      touch(allocation);
    }
    touch(goal);
    closeForm();
    const total = goal.monthlyAllocations.reduce((sum, item) => sum + Number(item.plannedWeight), 0);
    saveCurrentProject(total < 100 ? `Месячный план сохранён как черновик: распределено ${total}%` : "Месячный план сохранён");
  }

  async function submitTask(data, context) {
    const errors = validateTaskInput(data);
    if (hasErrors(errors)) return;
    const allocation = findAllocation(context.ids.blockId, context.ids.goalId, context.ids.allocationId);
    const existing = context.mode === "edit" ? allocation.tasks.find(item => item.id === context.ids.taskId) : null;
    let changedTask = existing;
    const affectedPeriods = existing ? [deepClone(existing)] : [];
    if (existing && data.status === "not-started" && existing.status !== "not-started" && Number(existing.progress) > 0) {
      const accepted = await confirmAction({ title: "Обнулить прогресс?", text: "Статус «Не начато» установит выполнение задачи на 0%.", confirmLabel: "Обнулить" });
      if (!accepted) return;
    }
    if (existing && !existing.parentTaskId && Boolean(existing.isExtra) !== Boolean(data.isExtra)) {
      const accepted = await confirmAction({
        title: data.isExtra ? "Сделать задачу дополнительной?" : "Включить задачу в исходный план?",
        text: "Изменятся показатели выполнения исходного плана и общего фактического прогресса.",
        confirmLabel: "Изменить тип"
      });
      if (!accepted) return;
    }
    if (context.mode === "create") {
      const parent = context.ids.parentTaskId ? allocation.tasks.find(item => item.id === context.ids.parentTaskId) : null;
      data.isExtra = parent ? parent.isExtra : Boolean(data.isExtra);
      const siblings = allocation.tasks.filter(item => item.parentTaskId === (parent?.id || null));
      const task = createTask({ ...data, sortOrder: siblings.length }, {
        projectId: state.currentProject.id,
        blockId: context.ids.blockId,
        goalId: context.ids.goalId,
        monthlyAllocationId: context.ids.allocationId
      }, parent?.id || null);
      allocation.tasks.push(task);
      changedTask = task;
    } else {
      const synced = applyProgressStatus(data.status, data.progress, existing.status, existing.progress);
      const schedule = taskScheduleFromInput(data);
      Object.assign(existing, {
        title: normalizeText(data.title),
        description: normalizeText(data.description),
        ...schedule,
        status: synced.status,
        progress: synced.progress,
        manualProgressEnabled: Boolean(data.manualProgressEnabled),
        manualProgress: data.manualProgressEnabled ? Number(data.manualProgress) : null,
        url: normalizeUrl(data.url) || "",
        nonCompletionReason: normalizeText(data.nonCompletionReason),
        isExtra: existing.parentTaskId ? allocation.tasks.find(item => item.id === existing.parentTaskId).isExtra : Boolean(data.isExtra)
      });
      if (!existing.parentTaskId) allocation.tasks.filter(item => item.parentTaskId === existing.id).forEach(child => { child.isExtra = existing.isExtra; touch(child); });
      touch(existing);
    }
    affectedPeriods.push(changedTask);
    touch(allocation);
    markSummariesStale(state.currentProject, affectedPeriods);
    closeForm();
    saveCurrentProject(context.mode === "create" ? "Задача создана" : "Задача обновлена");
  }

  function submitComment(data, context) {
    const errors = validateCommentInput(data);
    if (hasErrors(errors)) return;
    const task = findTask(context.ids.blockId, context.ids.goalId, context.ids.allocationId, context.ids.taskId);
    task.comments.push(createComment(data));
    touch(task);
    markSummariesStale(state.currentProject, task);
    closeForm();
    saveCurrentProject("Комментарий добавлен");
  }

  function findAllocationInProject(project, allocationId) {
    for (const block of project.blocks) for (const goal of block.goals) {
      const allocation = goal.monthlyAllocations.find(item => item.id === allocationId);
      if (allocation) return { block, goal, allocation };
    }
    return null;
  }

  function saveTwoProjectsAtomically(source, target) {
    const sourceKey = `${PROJECT_KEY_PREFIX}${source.id}`;
    const targetKey = `${PROJECT_KEY_PREFIX}${target.id}`;
    const oldSource = storage.readRaw(sourceKey);
    const oldTarget = storage.readRaw(targetKey);
    try {
      storage.saveProject(target);
      storage.saveProject(source);
    } catch (error) {
      try {
        if (oldSource !== null) storage.writeRaw(sourceKey, oldSource);
        if (oldTarget !== null) storage.writeRaw(targetKey, oldTarget);
      } catch (_) { /* Исходная ошибка важнее ошибки отката. */ }
      throw error;
    }
  }

  function submitMoveTask(data, context) {
    const targetProjectId = data.targetProjectId;
    const targetAllocationId = data.targetAllocationId;
    if (!targetProjectId || !targetAllocationId) {
      showToast("Выберите целевой месячный план", "error");
      return;
    }
    const sourceProject = state.currentProject;
    const sourceLocation = findTaskLocation(sourceProject, context.ids.taskId);
    const targetProject = targetProjectId === sourceProject.id ? sourceProject : storage.loadProject(targetProjectId);
    const targetLocation = findAllocationInProject(targetProject, targetAllocationId);
    if (!sourceLocation || !targetLocation) {
      showToast("Не удалось найти исходную задачу или целевой план", "error");
      return;
    }
    if (sourceLocation.allocation.id === targetLocation.allocation.id && sourceProject.id === targetProject.id) {
      closeForm();
      showToast("Задача уже находится в этом месячном плане", "warning");
      return;
    }
    const moving = sourceLocation.allocation.tasks.filter(item => item.id === context.ids.taskId || item.parentTaskId === context.ids.taskId);
    sourceLocation.allocation.tasks = sourceLocation.allocation.tasks.filter(item => !moving.includes(item));
    moving.forEach((task, index) => {
      task.projectId = targetProject.id;
      task.blockId = targetLocation.block.id;
      task.goalId = targetLocation.goal.id;
      task.monthlyAllocationId = targetLocation.allocation.id;
      if (!task.parentTaskId) task.sortOrder = targetLocation.allocation.tasks.filter(item => !item.parentTaskId).length;
      else task.sortOrder = index - 1;
      touch(task);
    });
    targetLocation.allocation.tasks.push(...moving);
    touch(sourceLocation.allocation);
    touch(targetLocation.allocation);
    markSummariesStale(sourceProject, moving);
    markSummariesStale(targetProject, moving);
    try {
      if (sourceProject.id === targetProject.id) storage.saveProject(sourceProject);
      else saveTwoProjectsAtomically(sourceProject, targetProject);
      closeForm();
      state.currentProject = storage.loadProject(sourceProject.id);
      render();
      showToast("Задача перенесена");
    } catch (error) {
      state.currentProject = storage.loadProject(sourceProject.id);
      showToast(error.message, "error", 6000);
    }
  }

  function submitSummary(data, context) {
    const summary = findSummaryById(context.ids.summaryType, context.ids.summaryId);
    if (!summary) return;
    Object.keys(summary.generatedContent.displaySections).forEach(key => {
      const field = `section_${key}`;
      if (field in data) summary.generatedContent.displaySections[key] = normalizeText(data[field]);
    });
    summary.manualConclusion = normalizeText(data.manualConclusion);
    summary.nextPeriodPlanAddition = normalizeText(data.nextPeriodPlanAddition);
    if (summary.periodType === "month") {
      summary.achievements = normalizeText(data.achievements);
      summary.problemsRisks = normalizeText(data.problemsRisks);
    }
    summary.updatedAt = nowIso();
    closeForm();
    saveCurrentProject("Итог сохранён");
  }

  async function generateSummary(type, period, existing = null) {
    if (existing) {
      existing = type === "week"
        ? findWeeklySummary(state.currentProject, period.isoWeekYear, period.isoWeek)
        : findMonthlySummary(state.currentProject, period.year, period.month);
      const accepted = await confirmAction({
        title: "Пересчитать итог?",
        text: "Автоматические разделы будут сформированы заново. Ручной вывод и ручные дополнения сохранятся.",
        confirmLabel: "Пересчитать"
      });
      if (!accepted) return null;
    }
    const content = type === "week"
      ? generateWeeklyContent(state.currentProject, period.isoWeekYear, period.isoWeek)
      : generateMonthlyContent(state.currentProject, period.year, period.month);
    if (existing) {
      existing.generatedContent = content;
      existing.isStale = false;
      existing.generatedAt = nowIso();
      existing.updatedAt = existing.generatedAt;
    } else {
      const record = createSummaryRecord(type, period, content);
      if (type === "week") state.currentProject.weeklySummaries.push(record);
      else state.currentProject.monthlySummaries.push(record);
      existing = record;
    }
    saveCurrentProject(type === "week" ? "Недельный итог сформирован" : "Месячный итог сформирован");
    return existing;
  }

  async function handleImportFile(file) {
    if (!file) return;
    try {
      const text = await file.text();
      state.pendingImport = parseImportPayload(safeJsonParse(text, "импортируемый файл"));
      openForm("import");
    } catch (error) {
      state.pendingImport = null;
      showToast(error.message || "Файл не удалось прочитать", "error", 6000);
    } finally {
      elements.importFileInput.value = "";
    }
  }

  async function submitImport(data) {
    const payload = state.pendingImport;
    if (!payload) return;
    try {
      if (payload.type === "project") {
        if (data.importMode === "replace") {
          if (!data.targetProjectId) throw new PlannerStorageError("Выберите целевой проект.");
          const targetName = storage.loadProject(data.targetProjectId).name;
          const accepted = await confirmAction({ title: "Полностью заменить проект?", text: `Все данные проекта «${targetName}» будут заменены содержимым файла.`, confirmLabel: "Заменить проект" });
          if (!accepted) return;
          replaceProjectFromImport(payload, data.targetProjectId);
          state.meta.lastOpenedProjectId = data.targetProjectId;
          storage.saveMeta(state.meta);
          state.currentProject = storage.loadProject(data.targetProjectId);
          showToast("Проект полностью заменён");
        } else {
          importProjectAsNew(payload);
          showToast("Проект импортирован как новый");
        }
      } else {
        if (data.restoreConfirmation !== "ВОССТАНОВИТЬ") {
          setFieldError("restoreConfirmation", "Введите слово ВОССТАНОВИТЬ заглавными буквами.");
          return;
        }
        restoreFullBackup(payload);
        showToast("Полный бэкап восстановлен");
      }
      state.pendingImport = null;
      closeForm();
      updateStorageIndicator();
      render();
    } catch (error) {
      showToast(error.message || "Импорт не выполнен", "error", 6000);
    }
  }

  function checked(data, name) {
    return data[name] === "on" || data[name] === true;
  }

  function printConfigFromData(data) {
    const author = normalizeText(data.author);
    if (!author) return { error: "Укажите автора отчёта." };
    const config = {
      periodType: data.periodType,
      author,
      year: Number(data.year), month: Number(data.month), quarter: Number(data.quarter),
      isoWeekYear: Number(data.isoWeekYear), isoWeek: Number(data.isoWeek),
      includeTitle: checked(data, "includeTitle"), includeGeneral: checked(data, "includeGeneral"),
      includeGoals: checked(data, "includeGoals"), includeCharts: checked(data, "includeCharts"),
      includeSummaries: checked(data, "includeSummaries"), includeTasks: checked(data, "includeTasks"),
      includeComments: checked(data, "includeComments"), includeExtra: checked(data, "includeExtra"),
      includeLinks: checked(data, "includeLinks"), includeDescriptions: checked(data, "includeDescriptions"),
      includeCancelled: checked(data, "includeCancelled"), fullCommentHistory: checked(data, "fullCommentHistory")
    };
    if (!Number.isInteger(config.year) || config.year < 2000 || config.year > 2100) return { error: "Укажите корректный год." };
    if (config.periodType === "week" && (!Number.isInteger(config.isoWeek) || config.isoWeek < 1 || config.isoWeek > 53)) return { error: "Укажите номер недели от 1 до 53." };
    return { config };
  }

  function printPeriodLabel(config) {
    if (config.periodType === "week") return `${config.isoWeek}-я неделя ${config.isoWeekYear}`;
    if (config.periodType === "month") return `${MONTHS[config.month - 1]} ${config.year}`;
    if (config.periodType === "quarter") return `${config.quarter}-й квартал ${config.year}`;
    return `${config.year} год`;
  }

  function entryMatchesPrintPeriod(entry, config) {
    const task = entry.task;
    if (config.periodType === "week") return task.isoWeekYear === config.isoWeekYear && task.isoWeek === config.isoWeek;
    if (config.periodType === "month") return task.year === config.year && task.month === config.month;
    if (config.periodType === "quarter") return task.year === config.year && task.month >= (config.quarter - 1) * 3 + 1 && task.month <= config.quarter * 3;
    return task.year === config.year;
  }

  function printEntries(project, config) {
    return projectTaskEntries(project).filter(entry => entryMatchesPrintPeriod(entry, config))
      .filter(entry => config.includeExtra || !entry.task.isExtra)
      .filter(entry => config.includeCancelled || entry.task.status !== "cancelled")
      .sort((a, b) => taskSortDate(a.task).localeCompare(taskSortDate(b.task)) || a.task.sortOrder - b.task.sortOrder);
  }

  function summariesForPrint(project, config) {
    if (config.periodType === "week") return project.weeklySummaries.filter(summary => summary.isoWeekYear === config.isoWeekYear && summary.isoWeek === config.isoWeek);
    if (config.periodType === "month") return project.monthlySummaries.filter(summary => summary.year === config.year && summary.month === config.month);
    if (config.periodType === "quarter") return project.monthlySummaries.filter(summary => summary.year === config.year && summary.month >= (config.quarter - 1) * 3 + 1 && summary.month <= config.quarter * 3);
    return [...project.weeklySummaries.filter(summary => summary.isoWeekYear === config.year), ...project.monthlySummaries.filter(summary => summary.year === config.year)];
  }

  function reportComments(task, config) {
    if (!config.includeComments) return [];
    const allowed = task.comments.filter(comment => comment.visibility === "public" && !comment.excludedFromReport);
    return config.fullCommentHistory ? allowed : allowed.slice(-1);
  }

  function renderPrintSummary(summary) {
    const sections = summary.generatedContent.displaySections;
    return `<article class="print-summary"><h3>${summaryPeriodLabel(summary)}</h3><p><b>План:</b> ${Math.round(summary.generatedContent.plannedProgress)}% · <b>Факт:</b> ${Math.round(summary.generatedContent.actualProgress)}%</p><p>${escapeHtml(summary.manualConclusion || "Ручной вывод не добавлен.").replace(/\n/g, "<br>")}</p>${summary.periodType === "month" && summary.problemsRisks ? `<p><b>Проблемы и риски:</b> ${escapeHtml(summary.problemsRisks)}</p>` : ""}<details open><summary>Автоматические разделы</summary>${Object.values(sections).map(text => `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>`).join("")}</details></article>`;
  }

  function renderPrintReport(config) {
    const project = state.currentProject;
    const entries = printEntries(project, config);
    const parentEntries = entries.filter(entry => !entry.task.parentTaskId);
    const progress = progressForEntries(parentEntries);
    const summaries = summariesForPrint(project, config);
    const periodLabel = printPeriodLabel(config);
    const goals = project.blocks.flatMap(block => block.goals.map(goal => ({ block, goal, progress: goalProgress(goal) })));
    const monthData = MONTHS.map((label, index) => ({ label, ...monthlyProjectProgress(project, config.year, index + 1) }));
    state.prePrintView = state.currentView;
    document.body.classList.add("print-preview-active");
    elements.mainContent.innerHTML = `
      <div class="print-preview-toolbar no-print"><div><p class="eyebrow">Предпросмотр PDF</p><h1>${escapeHtml(project.name)} · ${periodLabel}</h1></div><div class="inline-actions"><button class="button button-secondary" data-action="close-print" type="button">Вернуться</button><button class="button button-primary" data-action="execute-print" type="button">Печать / Сохранить PDF</button></div></div>
      <section class="print-report" id="printReport">
        ${config.includeTitle ? `<section class="print-cover"><div class="print-brand">Рабочий планировщик</div><div><p>Отчёт по проекту</p><h1>${escapeHtml(project.name)}</h1><h2>${periodLabel}</h2></div><dl><div><dt>Автор</dt><dd>${escapeHtml(config.author)}</dd></div><div><dt>Дата формирования</dt><dd>${formatDate(localTodayKey())}</dd></div><div><dt>Плановый горизонт</dt><dd>${formatDate(project.targetEndDate)}</dd></div></dl></section>` : ""}
        ${config.includeGeneral ? `<section class="print-section"><h2>Общие показатели</h2><div class="print-kpis"><div><span>Прогресс проекта</span><strong>${Math.round(projectProgress(project))}%</strong></div><div><span>Выполнение исходного плана</span><strong>${Math.round(progress.planned)}%</strong></div><div><span>Общий фактический прогресс</span><strong>${Math.round(progress.actual)}%</strong></div><div><span>Задач в отчёте</span><strong>${parentEntries.length}</strong></div><div><span>Просрочено</span><strong>${parentEntries.filter(entry => isTaskOverdue(entry.task)).length}</strong></div></div></section>` : ""}
        ${config.includeGoals ? `<section class="print-section"><h2>Прогресс годовых целей</h2><div class="print-goals">${goals.length ? goals.map(item => `<div><div><strong>${escapeHtml(item.goal.title)}</strong><small>${escapeHtml(item.block.name)}</small></div><div class="bar-track"><span style="width:${Math.max(0, Math.min(100, item.progress.final))}%"></span></div><b>${Math.round(item.progress.final)}%</b></div>`).join("") : `<p>Годовых целей нет.</p>`}</div></section>` : ""}
        ${config.includeCharts ? `<section class="print-section"><h2>Выполнение по месяцам</h2><div class="print-month-chart">${monthData.map(item => `<div><span style="height:${Math.max(2, Math.min(100, item.actual))}%"></span><b>${Math.round(item.actual)}%</b><small>${item.label.slice(0,3)}</small></div>`).join("")}</div></section>` : ""}
        ${config.includeSummaries ? `<section class="print-section"><h2>Итоги периода</h2>${summaries.length ? summaries.map(renderPrintSummary).join("") : `<p>Сформированных итогов за период нет.</p>`}</section>` : ""}
        ${config.includeTasks ? `<section class="print-section print-tasks"><h2>Детальный список задач</h2><table><thead><tr><th>Задача</th><th>Цель</th><th>Срок</th><th>Статус</th><th>Прогресс</th><th>Причина и комментарии</th></tr></thead><tbody>${entries.length ? entries.map(entry => {
          const comments = reportComments(entry.task, config);
          return `<tr><td><strong>${entry.task.parentTaskId ? "↳ " : ""}${escapeHtml(entry.task.title)}</strong>${entry.task.isExtra ? `<em>Extra</em>` : ""}${config.includeDescriptions && entry.task.description ? `<small>${escapeHtml(entry.task.description)}</small>` : ""}</td><td>${escapeHtml(entry.block.name)}<small>${escapeHtml(entry.goal.title)} → ${escapeHtml(entry.allocation.title)}</small></td><td>${taskScheduleLabel(entry.task)}</td><td>${statusLabel(entry.task.status)}</td><td>${Math.round(finalTaskProgress(entry.task, entry.allocation.tasks))}%</td><td>${entry.task.nonCompletionReason ? `<p><b>Причина:</b> ${escapeHtml(entry.task.nonCompletionReason)}</p>` : ""}${comments.map(comment => `<p><b>Комментарий ${formatDate(comment.createdAt.slice(0,10))}:</b> ${escapeHtml(comment.text)}</p>`).join("")}${config.includeLinks && entry.task.url ? `<a href="${escapeHtml(entry.task.url)}">${escapeHtml(entry.task.url)}</a>` : ""}</td></tr>`;
        }).join("") : `<tr><td colspan="6">Задач за выбранный период нет.</td></tr>`}</tbody></table></section>` : ""}
      </section>`;
  }

  function submitPrint(data) {
    const result = printConfigFromData(data);
    if (result.error) {
      setFieldError("author", result.error);
      return;
    }
    state.meta.settings.printAuthor = result.config.author;
    saveMetaOnly();
    closeForm();
    renderPrintReport(result.config);
  }

  function closePrintPreview() {
    document.body.classList.remove("print-preview-active");
    state.currentView = state.prePrintView || state.currentView;
    state.prePrintView = null;
    render();
  }

  async function confirmAction({ title, text, confirmLabel = "Удалить" }) {
    elements.confirmTitle.textContent = title;
    elements.confirmText.textContent = text;
    elements.confirmDialog.querySelector('[data-confirm="accept"]').textContent = confirmLabel;
    elements.confirmDialog.showModal();
    return new Promise(resolve => { state.confirmResolver = resolve; });
  }

  function resolveConfirm(value) {
    elements.confirmDialog.close();
    state.confirmResolver?.(value);
    state.confirmResolver = null;
  }

  async function deleteCurrentProject() {
    const project = state.currentProject;
    if (!project) return;
    const accepted = await confirmAction({
      title: "Удалить проект?",
      text: `Проект «${project.name}» и вся его структура будут удалены без возможности восстановления.`,
      confirmLabel: "Удалить проект"
    });
    if (!accepted) return;
    const nextMeta = deepClone(state.meta);
    nextMeta.projectIds = nextMeta.projectIds.filter(id => id !== project.id);
    nextMeta.lastOpenedProjectId = nextMeta.projectIds[0] || null;
    try {
      storage.deleteProject(project.id, nextMeta);
      state.meta = nextMeta;
      state.currentProject = loadFirstAvailableProject(nextMeta.lastOpenedProjectId);
      render();
      updateStorageIndicator();
      showToast("Проект удалён");
    } catch (error) {
      showToast(error.message, "error", 6000);
    }
  }

  async function deleteBlock(blockId) {
    const block = findBlock(blockId);
    const counts = countBlockChildren(block);
    const accepted = await confirmAction({
      title: "Удалить блок целей?",
      text: `Будут удалены: ${counts.goals} целей, ${counts.allocations} месячных планов, ${counts.tasks} задач, ${counts.subtasks} подзадач и ${counts.comments} комментариев, включая прошлые периоды.`,
      confirmLabel: "Удалить блок"
    });
    if (!accepted) return;
    state.currentProject.blocks = state.currentProject.blocks.filter(item => item.id !== blockId);
    normalizeBlockOrder(state.currentProject);
    markSummariesStale(state.currentProject);
    saveCurrentProject("Блок и вложенные данные удалены");
  }

  async function deleteGoal(blockId, goalId) {
    const block = findBlock(blockId);
    const goal = findGoal(blockId, goalId);
    const counts = countGoalChildren(goal);
    const accepted = await confirmAction({
      title: "Удалить годовую цель?",
      text: `Будут удалены ${counts.allocations} месячных планов, ${counts.tasks} задач, ${counts.subtasks} подзадач и ${counts.comments} комментариев во всех периодах.`,
      confirmLabel: "Удалить цель"
    });
    if (!accepted) return;
    block.goals = block.goals.filter(item => item.id !== goalId);
    touch(block);
    markSummariesStale(state.currentProject);
    saveCurrentProject("Цель и вложенные данные удалены");
  }

  async function deleteAllocation(blockId, goalId, allocationId) {
    const goal = findGoal(blockId, goalId);
    const allocation = findAllocation(blockId, goalId, allocationId);
    const taskCount = allocation.tasks.filter(task => !task.parentTaskId).length;
    const subtaskCount = allocation.tasks.filter(task => task.parentTaskId).length;
    const accepted = await confirmAction({
      title: "Удалить месячный план?",
      text: `План «${allocation.title}», ${taskCount} задач и ${subtaskCount} подзадач будут физически удалены, включая прошлые недели.`,
      confirmLabel: "Удалить месяц"
    });
    if (!accepted) return;
    goal.monthlyAllocations = goal.monthlyAllocations.filter(item => item.id !== allocationId);
    touch(goal);
    markSummariesStale(state.currentProject, allocation.tasks);
    saveCurrentProject("Месячный план удалён");
  }

  function normalizeTaskOrder(allocation, parentTaskId = null) {
    allocation.tasks.filter(task => task.parentTaskId === parentTaskId).sort((a, b) => a.sortOrder - b.sortOrder).forEach((task, index) => { task.sortOrder = index; });
  }

  function moveTaskOrder(blockId, goalId, allocationId, taskId, direction) {
    const allocation = findAllocation(blockId, goalId, allocationId);
    const task = allocation.tasks.find(item => item.id === taskId);
    const siblings = allocation.tasks.filter(item => item.parentTaskId === task.parentTaskId).sort((a, b) => a.sortOrder - b.sortOrder);
    const index = siblings.findIndex(item => item.id === taskId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= siblings.length) return;
    [siblings[index].sortOrder, siblings[target].sortOrder] = [siblings[target].sortOrder, siblings[index].sortOrder];
    touch(task);
    touch(siblings[target]);
    saveCurrentProject("Порядок задач сохранён");
  }

  function duplicateTask(blockId, goalId, allocationId, taskId) {
    const allocation = findAllocation(blockId, goalId, allocationId);
    const source = allocation.tasks.find(item => item.id === taskId);
    const copyId = uid();
    const timestamp = nowIso();
    const copy = {
      ...deepClone(source), id: copyId, parentTaskId: null, title: `Копия — ${source.title}`,
      status: "not-started", progress: 0, manualProgressEnabled: false, manualProgress: null,
      nonCompletionReason: "", comments: [], sortOrder: allocation.tasks.filter(item => !item.parentTaskId).length, createdAt: timestamp, updatedAt: timestamp
    };
    const children = allocation.tasks.filter(item => item.parentTaskId === source.id).map((child, index) => ({
      ...deepClone(child), id: uid(), parentTaskId: copyId, status: "not-started", progress: 0,
      manualProgressEnabled: false, manualProgress: null, nonCompletionReason: "", comments: [], sortOrder: index, createdAt: timestamp, updatedAt: timestamp
    }));
    allocation.tasks.push(copy, ...children);
    touch(allocation);
    markSummariesStale(state.currentProject, [copy, ...children]);
    saveCurrentProject("Копия задачи создана");
  }

  async function deleteTask(blockId, goalId, allocationId, taskId) {
    const allocation = findAllocation(blockId, goalId, allocationId);
    const task = allocation.tasks.find(item => item.id === taskId);
    const removed = allocation.tasks.filter(item => item.id === taskId || item.parentTaskId === taskId);
    const accepted = await confirmAction({
      title: task.parentTaskId ? "Удалить подзадачу?" : "Удалить задачу?",
      text: task.parentTaskId ? `Подзадача «${task.title}» будет удалена.` : `Задача «${task.title}» и ${removed.length - 1} подзадач будут удалены. Отменить действие можно в течение 10 секунд.`,
      confirmLabel: "Удалить"
    });
    if (!accepted) return;
    if (state.undoDelete?.timer) clearTimeout(state.undoDelete.timer);
    allocation.tasks = allocation.tasks.filter(item => !removed.includes(item));
    normalizeTaskOrder(allocation, task.parentTaskId || null);
    touch(allocation);
    markSummariesStale(state.currentProject, removed);
    const snapshot = {
      projectId: state.currentProject.id, blockId, goalId, allocationId,
      tasks: deepClone(removed), expiresAt: Date.now() + 10000, timer: null
    };
    state.undoDelete = snapshot;
    if (!saveCurrentProject("")) {
      allocation.tasks.push(...removed);
      normalizeTaskOrder(allocation, task.parentTaskId || null);
      state.undoDelete = null;
      return;
    }
    snapshot.timer = setTimeout(() => { if (state.undoDelete === snapshot) state.undoDelete = null; }, 10000);
    showUndoToast("Задача удалена", restoreDeletedTask);
  }

  function restoreDeletedTask() {
    const snapshot = state.undoDelete;
    if (!snapshot || Date.now() > snapshot.expiresAt) {
      showToast("Время для восстановления истекло", "warning");
      state.undoDelete = null;
      return;
    }
    const project = snapshot.projectId === state.currentProject?.id ? state.currentProject : storage.loadProject(snapshot.projectId);
    const location = findAllocationInProject(project, snapshot.allocationId);
    if (!location) {
      showToast("Месячный план уже удалён — восстановление невозможно", "error");
      return;
    }
    location.allocation.tasks.push(...snapshot.tasks);
    touch(location.allocation);
    storage.saveProject(project);
    if (project.id === state.currentProject?.id) state.currentProject = project;
    clearTimeout(snapshot.timer);
    state.undoDelete = null;
    render();
    showToast("Задача восстановлена");
  }

  async function toggleCommentReport(blockId, goalId, allocationId, taskId, commentId) {
    const task = findTask(blockId, goalId, allocationId, taskId);
    const comment = task.comments.find(item => item.id === commentId);
    if (!comment || comment.visibility !== "public") return;
    const accepted = await confirmAction({
      title: comment.excludedFromReport ? "Вернуть комментарий в отчёт?" : "Исключить комментарий из отчёта?",
      text: "Текст и дата останутся в истории задачи без изменений.",
      confirmLabel: comment.excludedFromReport ? "Вернуть" : "Исключить"
    });
    if (!accepted) return;
    comment.excludedFromReport = !comment.excludedFromReport;
    touch(task);
    markSummariesStale(state.currentProject, task);
    saveCurrentProject(comment.excludedFromReport ? "Комментарий исключён из отчёта" : "Комментарий возвращён в отчёт");
  }

  function moveBlock(blockId, direction) {
    const ordered = [...state.currentProject.blocks].sort((a, b) => a.sortOrder - b.sortOrder);
    const index = ordered.findIndex(block => block.id === blockId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ordered.length) return;
    [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
    state.currentProject.blocks = ordered;
    normalizeBlockOrder(state.currentProject);
    saveCurrentProject("Порядок блоков сохранён");
  }

  function loadFirstAvailableProject(preferredId = null) {
    const candidates = preferredId ? [preferredId, ...state.meta.projectIds.filter(id => id !== preferredId)] : state.meta.projectIds;
    for (const id of candidates) {
      try {
        const project = storage.loadProject(id);
        state.meta.lastOpenedProjectId = id;
        return project;
      } catch (error) {
        state.brokenProjects.set(id, error.message);
      }
    }
    state.meta.lastOpenedProjectId = null;
    return null;
  }

  function switchProject(id) {
    try {
      const project = storage.loadProject(id);
      state.currentProject = project;
      state.meta.lastOpenedProjectId = id;
      if (saveMetaOnly()) render();
    } catch (error) {
      state.brokenProjects.set(id, error.message);
      showToast(`Проект не открыт: ${error.message}`, "error", 6000);
      populateProjectSelect();
    }
  }

  function switchView(view) {
    if (!["week", "year", "month", "summaries", "dashboard"].includes(view)) return;
    state.currentView = view;
    state.meta.lastOpenedView = view;
    saveMetaOnly();
    render();
    elements.mainContent.focus({ preventScroll: true });
  }

  function changeWeek(offset) {
    state.selectedWeek = shiftWeek(state.selectedWeek.isoWeekYear, state.selectedWeek.isoWeek, offset);
    render();
  }

  async function quickUpdateTask(target, kind) {
    const { blockId, goalId, allocationId, taskId } = target.dataset;
    const task = findTask(blockId, goalId, allocationId, taskId);
    if (!task) return;
    if (kind === "status") {
      const nextStatus = target.value;
      if (["moved", "cancelled"].includes(nextStatus) && !normalizeText(task.nonCompletionReason)) {
        showToast("Для переноса или отмены сначала укажите причину в форме «Изменить»", "warning", 5000);
        render();
        return;
      }
      if (nextStatus === "not-started" && task.status !== "not-started" && Number(task.progress) > 0) {
        const accepted = await confirmAction({ title: "Обнулить прогресс?", text: "Статус «Не начато» установит выполнение задачи на 0%.", confirmLabel: "Обнулить" });
        if (!accepted) { render(); return; }
      }
      const synced = applyProgressStatus(nextStatus, task.progress, task.status, task.progress);
      task.status = synced.status;
      task.progress = synced.progress;
    } else {
      const value = Number(target.value);
      if (!Number.isFinite(value) || value < 0 || value > 100) {
        showToast("Процент должен быть от 0 до 100", "error");
        render();
        return;
      }
      const synced = applyProgressStatus(task.status, value, task.status, task.progress);
      task.status = synced.status;
      task.progress = synced.progress;
    }
    touch(task);
    markSummariesStale(state.currentProject, task);
    saveCurrentProject("Задача обновлена");
  }

  function resetFilters() {
    state.filters = { search: "", status: "all", type: "all", overdueOnly: false };
    render();
  }

  function setViewStateForTests(input = {}) {
    if (input.week) state.selectedWeek = { ...input.week };
    if (input.month) state.selectedMonth = { ...input.month };
    if (input.filters) state.filters = { ...state.filters, ...input.filters };
    if (input.visibility) state.meta.settings.visibility = { ...visibilitySettings(), ...input.visibility };
  }

  async function handleAction(action, target) {
    const { blockId, goalId, allocationId, taskId, commentId, summaryType, summaryId } = target.dataset;
    switch (action) {
      case "create-project": openForm("project"); break;
      case "edit-project": if (state.currentProject) openForm("project", "edit"); break;
      case "delete-project": await deleteCurrentProject(); break;
      case "create-block": openForm("block"); break;
      case "edit-block": openForm("block", "edit", { blockId }); break;
      case "delete-block": await deleteBlock(blockId); break;
      case "move-block-up": moveBlock(blockId, -1); break;
      case "move-block-down": moveBlock(blockId, 1); break;
      case "create-goal": openForm("goal", "create", { blockId }); break;
      case "edit-goal": openForm("goal", "edit", { blockId, goalId }); break;
      case "delete-goal": await deleteGoal(blockId, goalId); break;
      case "create-allocation": openForm("allocation", "create", { blockId, goalId }); break;
      case "edit-allocation": openForm("allocation", "edit", { blockId, goalId, allocationId }); break;
      case "delete-allocation": await deleteAllocation(blockId, goalId, allocationId); break;
      case "create-task": openForm("task", "create", { blockId, goalId, allocationId, isExtra: false }); break;
      case "create-extra-task": openForm("task", "create", { blockId, goalId, allocationId, isExtra: true }); break;
      case "create-subtask": openForm("task", "create", { blockId, goalId, allocationId, parentTaskId: taskId }); break;
      case "edit-task": openForm("task", "edit", { blockId, goalId, allocationId, taskId }); break;
      case "duplicate-task": duplicateTask(blockId, goalId, allocationId, taskId); break;
      case "move-task": openForm("move-task", "create", { taskId }); break;
      case "move-task-up": moveTaskOrder(blockId, goalId, allocationId, taskId, -1); break;
      case "move-task-down": moveTaskOrder(blockId, goalId, allocationId, taskId, 1); break;
      case "add-comment": openForm("comment", "create", { blockId, goalId, allocationId, taskId }); break;
      case "toggle-comment-report": await toggleCommentReport(blockId, goalId, allocationId, taskId, commentId); break;
      case "delete-task": await deleteTask(blockId, goalId, allocationId, taskId); break;
      case "open-year": switchView("year"); break;
      case "previous-week": changeWeek(-1); break;
      case "next-week": changeWeek(1); break;
      case "current-week": state.selectedWeek = isoWeekParts(localTodayKey()); render(); break;
      case "reset-filters": resetFilters(); break;
      case "export-project": downloadJson(buildProjectExport(), `planner_${safeFilename(state.currentProject.name)}_${localTodayKey()}.json`); showToast("Экспорт проекта подготовлен"); break;
      case "full-backup": downloadJson(buildFullBackup(), `planner_full_backup_${localTodayKey()}.json`); showToast("Полный бэкап подготовлен"); break;
      case "import-data": elements.importFileInput.click(); break;
      case "open-print": openForm("print"); break;
      case "execute-print": window.print(); break;
      case "close-print": closePrintPreview(); break;
      case "generate-week-summary": await generateSummary("week", state.selectedWeek, findWeeklySummary(state.currentProject, state.selectedWeek.isoWeekYear, state.selectedWeek.isoWeek)); break;
      case "generate-month-summary": await generateSummary("month", state.selectedMonth, findMonthlySummary(state.currentProject, state.selectedMonth.year, state.selectedMonth.month)); break;
      case "edit-summary": openForm("summary", "edit", { summaryType, summaryId }); break;
      case "regenerate-summary": {
        const summary = findSummaryById(summaryType, summaryId);
        if (summary) await generateSummary(summaryType, summaryType === "week" ? { isoWeekYear: summary.isoWeekYear, isoWeek: summary.isoWeek } : { year: summary.year, month: summary.month }, summary);
        break;
      }
      case "open-home": switchView(state.currentProject ? "week" : "year"); break;
      case "close-form": closeForm(); break;
      default: break;
    }
  }

  function bindEvents() {
    document.addEventListener("click", event => {
      const actionTarget = event.target.closest("[data-action]");
      if (!actionTarget) return;
      event.preventDefault();
      handleAction(actionTarget.dataset.action, actionTarget);
    });

    elements.mainNav.addEventListener("click", event => {
      const button = event.target.closest("[data-view]");
      if (button) switchView(button.dataset.view);
    });

    elements.projectSelect.addEventListener("change", event => switchProject(event.target.value));

    elements.entityForm.addEventListener("submit", event => {
      event.preventDefault();
      clearFieldErrors();
      const context = state.formContext;
      const data = formDataObject();
      if (!context) return;
      if (context.type === "project") submitProject(data, context.mode);
      if (context.type === "block") submitBlock(data, context);
      if (context.type === "goal") submitGoal(data, context);
      if (context.type === "allocation") submitAllocation(data, context);
      if (context.type === "task") submitTask(data, context);
      if (context.type === "comment") submitComment(data, context);
      if (context.type === "move-task") submitMoveTask(data, context);
      if (context.type === "summary") submitSummary(data, context);
      if (context.type === "import") submitImport(data, context);
      if (context.type === "print") submitPrint(data, context);
    });

    elements.formFields.addEventListener("change", event => {
      if (event.target.name === "manualProgressEnabled") {
        const container = elements.formFields.querySelector("[data-manual-progress-field]");
        if (container) container.hidden = !event.target.checked;
      }
      if (event.target.name === "scheduleType") {
        const exact = event.target.value === "date";
        elements.formFields.querySelector("[data-schedule-date]").hidden = !exact;
        elements.formFields.querySelector("[data-schedule-week]").hidden = exact;
      }
      if (event.target.name === "targetProjectId") {
        elements.formFields.innerHTML = renderMoveFields(event.target.value);
      }
    });

    elements.mainContent.addEventListener("change", async event => {
      if (event.target.matches("[data-task-sort]")) {
        state.taskSort.set(event.target.dataset.allocationId, event.target.value);
        render();
      }
      if (event.target.matches("[data-quick-status]")) await quickUpdateTask(event.target, "status");
      if (event.target.matches("[data-quick-progress]")) await quickUpdateTask(event.target, "progress");
      if (event.target.matches("[data-month-year]")) { state.selectedMonth.year = Number(event.target.value); render(); }
      if (event.target.matches("[data-month-number]")) { state.selectedMonth.month = Number(event.target.value); render(); }
      if (event.target.matches("[data-filter-status]")) { state.filters.status = event.target.value; render(); }
      if (event.target.matches("[data-filter-type]")) { state.filters.type = event.target.value; render(); }
      if (event.target.matches("[data-filter-overdue]")) { state.filters.overdueOnly = event.target.checked; render(); }
      if (event.target.matches("[data-visibility]")) {
        state.meta.settings.visibility = { ...visibilitySettings(), [event.target.dataset.visibility]: event.target.checked };
        saveMetaOnly();
        render();
      }
    });

    elements.mainContent.addEventListener("input", event => {
      if (!event.target.matches("[data-filter-search]")) return;
      state.filters.search = event.target.value;
      clearTimeout(state.filterTimer);
      state.filterTimer = setTimeout(render, 250);
    });

    elements.confirmDialog.addEventListener("click", event => {
      const button = event.target.closest("[data-confirm]");
      if (button) resolveConfirm(button.dataset.confirm === "accept");
    });

    elements.formDialog.addEventListener("cancel", event => {
      event.preventDefault();
      closeForm();
    });

    elements.confirmDialog.addEventListener("cancel", event => {
      event.preventDefault();
      resolveConfirm(false);
    });

    elements.importFileInput.addEventListener("change", event => handleImportFile(event.target.files?.[0]));
  }

  function initialize() {
    try {
      const migratedLegacy = storage.migrateLegacyRootIfNeeded();
      state.meta = storage.loadMeta();
      state.currentView = state.meta.lastOpenedView || "week";
      state.currentProject = loadFirstAvailableProject(state.meta.lastOpenedProjectId);
      if (state.meta.lastOpenedProjectId !== state.currentProject?.id) state.meta.lastOpenedProjectId = state.currentProject?.id || null;
      storage.saveMeta(state.meta);
      bindEvents();
      render();
      updateStorageIndicator();
      if (migratedLegacy) showToast("Данные обновлены до новой версии");
      if (!migratedLegacy && storage.readRaw(LEGACY_BACKUP_KEY) && storage.readRaw(META_KEY)) {
        // Резерв удаляется только после следующего успешного запуска.
        storage.removeRaw(LEGACY_BACKUP_KEY);
        storage.removeRaw(LEGACY_KEY);
      }
    } catch (error) {
      bindEvents();
      renderFatal(error);
    }
  }

  window.PlannerApp = Object.freeze({
    version: CURRENT_SCHEMA_VERSION,
    getState: () => deepClone({ meta: state.meta, currentProject: state.currentProject, currentView: state.currentView, selectedWeek: state.selectedWeek, selectedMonth: state.selectedMonth, filters: state.filters }),
    storage,
    backups: Object.freeze({ buildProjectExport, buildFullBackup, parseImportPayload, remapProjectIds, importProjectAsNew, replaceProjectFromImport, restoreFullBackup }),
    migrateData,
    validators: Object.freeze({ validateProjectInput, validateBlockInput, validateGoalInput, validateAllocationInput, validateTaskInput, validateCommentInput }),
    factories: Object.freeze({ createProject, createBlock, createGoal, createAllocation, createTask, createComment }),
    calculations: Object.freeze({ isoWeekParts, isoWeekStart, weekDates, shiftWeek, weekIntersectsMonth, isWorkingDate, normalizeUrl, applyProgressStatus, automaticTaskProgress, finalTaskProgress, periodProgress, allocationProgress, goalProgress, blockProgress, projectProgress, isTaskOverdue, generateWeeklyContent, generateMonthlyContent, monthlyProjectProgress }),
    testing: Object.freeze({
      countGoalChildren,
      countBlockChildren,
      markSummariesStale,
      normalizeBlockOrder,
      isSafeId,
      submitBlock,
      submitGoal,
      submitAllocation,
      submitTask,
      submitComment,
      submitMoveTask,
      duplicateTask,
      deleteTask,
      resolveConfirm,
      toggleCommentReport,
      moveTaskOrder,
      restoreDeletedTask,
      findTaskLocation,
      taskMatchesSearch,
      taskMatchesFilters,
      quickUpdateTask,
      resetFilters,
      setViewStateForTests,
      generateSummary,
      submitSummary,
      findWeeklySummary,
      findMonthlySummary,
      renderSummaries,
      renderDashboard,
      printConfigFromData,
      printEntries,
      reportComments,
      renderPrintReport,
      closePrintPreview
    }),
    render,
    switchView
  });

  initialize();
})();
