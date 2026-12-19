// Reports failures from the weekly scheduled CI run (the "canary") as a GitHub
// issue. Kept out of canary.yml so the workflow stays small and the logic can
// be read and tested as ordinary JavaScript.

const MARKER = "<!-- weekly-canary -->";

const JOB_LABELS = {
  validation: "Validation",
  aocc: "AOCC",
  armflang: "ARM Flang",
  gfortran: "GFortran",
  flang: "Flang",
  ifort: "Ifort (Classic)",
  ifx: "Ifx",
  lfortran: "LFortran",
  "nvfortran-ng": "NVFortran NG",
  nvfortran: "NVFORTRAN",
};

const INLINE_JOB_LABELS = [
  ["sequential installations", "Sequential installations"],
  ["cache save and restore (ifx)", "Cache (ifx)"],
  ["cache save and restore (nvfortran)", "Cache (nvfortran)"],
  ["cache save (gfortran)", "Cache save (gfortran)"],
  ["cache restore (gfortran)", "Cache restore (gfortran)"],
];

function jobLabel(name) {
  const inline = INLINE_JOB_LABELS.find(([prefix]) => name.startsWith(prefix));
  if (inline) return inline[1];
  // Reusable workflow jobs are named "<caller job> / <inner job>".
  return JOB_LABELS[name.split(" / ")[0]] ?? name;
}

module.exports = async function reportCanary({ github, context }) {
  const run = context.payload.workflow_run;
  if (run.event !== "schedule") {
    console.log(
      `Ignoring ${run.event} CI run; canary reports only cover scheduled runs.`,
    );
    return;
  }

  const repo = { owner: context.repo.owner, repo: context.repo.repo };
  // Delimited so run 1234 does not match a report for run 12345.
  const runLink = `(${run.html_url})`;

  const jobs = await github.paginate(
    github.rest.actions.listJobsForWorkflowRun,
    { ...repo, run_id: run.id, per_page: 100 },
  );
  const failed = new Set(
    jobs
      .filter((job) => ["failure", "timed_out"].includes(job.conclusion))
      .map((job) => jobLabel(job.name)),
  );
  const lines = [...failed].map((name) => `- ${name}`);
  const title = `Weekly Canary: ${lines.length} integration job(s) failed`;

  const openIssues = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: "open",
    per_page: 100,
  });
  const issue = openIssues.find(
    (candidate) => !candidate.pull_request && candidate.body?.includes(MARKER),
  );

  if (failed.size === 0) {
    if (!issue) return;
    console.log(`All canary jobs passed; closing issue #${issue.number}.`);
    await github.rest.issues.createComment({
      ...repo,
      issue_number: issue.number,
      body: `The scheduled CI run on ${run.head_sha.slice(0, 12)} passed; closing this issue.\n\n[View the workflow run](${run.html_url})`,
    });
    await github.rest.issues.update({
      ...repo,
      issue_number: issue.number,
      state: "closed",
    });
    return;
  }

  if (issue) {
    const comments = await github.paginate(github.rest.issues.listComments, {
      ...repo,
      issue_number: issue.number,
      per_page: 100,
    });
    if ([issue, ...comments].some((item) => item.body?.includes(runLink))) {
      console.log(`Canary issue #${issue.number} already reports this run.`);
      return;
    }
    console.log(`Adding report to existing canary issue #${issue.number}.`);
    await github.rest.issues.update({
      ...repo,
      issue_number: issue.number,
      title,
    });
    await github.rest.issues.createComment({
      ...repo,
      issue_number: issue.number,
      body: [
        `The scheduled CI run on ${run.head_sha.slice(0, 12)} has failures in:`,
        "",
        ...lines,
        "",
        `[View the workflow run](${run.html_url}) for details on the failed jobs.`,
      ].join("\n"),
    });
    return;
  }

  await github.rest.issues.create({
    ...repo,
    title,
    body: [
      "## Weekly Canary Failure Report",
      "",
      "The weekly CI canary run detected failures in the following integration jobs:",
      "",
      ...lines,
      "",
      "These failures typically indicate upstream breakage — installer URLs, package repositories, Homebrew formulae, hosted runner images, or `latest` resolution may have changed without a code modification.",
      "",
      `[View the workflow run](${run.html_url}) for details on the failed jobs.`,
      "",
      MARKER,
    ].join("\n"),
  });
};
