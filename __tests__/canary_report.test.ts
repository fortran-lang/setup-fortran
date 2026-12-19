const reportCanary = require("../.github/scripts/canary-report.cjs") as (args: {
  github: unknown;
  context: unknown;
}) => Promise<void>;

const RUN_URL =
  "https://github.com/fortran-lang/setup-fortran/actions/runs/1234";
const MARKER = "<!-- weekly-canary -->";

const context = {
  repo: { owner: "fortran-lang", repo: "setup-fortran" },
  payload: {
    workflow_run: {
      event: "schedule",
      id: 1234,
      html_url: RUN_URL,
      head_sha: "0123456789abcdef0123456789abcdef01234567",
    },
  },
};

interface Fixtures {
  jobs?: Array<{ name: string; conclusion: string }>;
  openIssues?: Array<{
    number: number;
    body?: string | null;
    pull_request?: unknown;
  }>;
  comments?: Array<{ body?: string | null }>;
}

function setup(fixtures: Fixtures = {}) {
  const listJobs = jest.fn();
  const listForRepo = jest.fn();
  const listComments = jest.fn();
  const paginate = jest.fn(async (endpoint: unknown) => {
    if (endpoint === listJobs) return fixtures.jobs ?? [];
    if (endpoint === listForRepo) return fixtures.openIssues ?? [];
    if (endpoint === listComments) return fixtures.comments ?? [];
    throw new Error("unexpected paginated endpoint");
  });
  const createComment = jest.fn().mockResolvedValue({});
  const update = jest.fn().mockResolvedValue({});
  const create = jest.fn().mockResolvedValue({});
  const github = {
    paginate,
    rest: {
      actions: { listJobsForWorkflowRun: listJobs },
      issues: { listForRepo, listComments, createComment, update, create },
    },
  };
  return { github, createComment, update, create };
}

describe("canary report", () => {
  it("opens an issue for the first failing run", async () => {
    const { github, create, update, createComment } = setup({
      jobs: [
        { name: "gfortran / 16 ubuntu-24.04", conclusion: "failure" },
        { name: "validation / unit tests", conclusion: "success" },
        {
          name: "cache save (gfortran) (ubuntu-24.04)",
          conclusion: "timed_out",
        },
      ],
    });

    await reportCanary({ github, context });

    expect(create).toHaveBeenCalledTimes(1);
    const created = create.mock.calls[0][0] as Record<string, string>;
    expect(created.title).toBe("Weekly Canary: 2 integration job(s) failed");
    expect(created.body).toContain("- GFortran");
    expect(created.body).toContain("- Cache save (gfortran)");
    expect(created.body).not.toContain("- Validation");
    expect(created.body).toContain(MARKER);
    expect(created.body).toContain(`(${RUN_URL})`);
    expect(update).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
  });

  it("comments on the open canary issue for a new failing run", async () => {
    const { github, create, update, createComment } = setup({
      jobs: [{ name: "validation / unit tests", conclusion: "failure" }],
      openIssues: [{ number: 7, body: `old report\n${MARKER}` }],
    });

    await reportCanary({ github, context });

    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        issue_number: 7,
        title: "Weekly Canary: 1 integration job(s) failed",
      }),
    );
    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        issue_number: 7,
        body: expect.stringContaining("- Validation"),
      }),
    );
    expect(createComment.mock.calls[0][0].body).toContain(`(${RUN_URL})`);
  });

  it("does not report the same run twice", async () => {
    const { github, create, update, createComment } = setup({
      jobs: [{ name: "validation / unit tests", conclusion: "failure" }],
      openIssues: [{ number: 7, body: `old report\n${MARKER}` }],
      comments: [{ body: `already reported (${RUN_URL})` }],
    });

    await reportCanary({ github, context });

    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
  });

  it("does not treat a longer run id as already reported", async () => {
    const { github, createComment } = setup({
      jobs: [{ name: "validation / unit tests", conclusion: "failure" }],
      openIssues: [{ number: 7, body: `old report\n${MARKER}` }],
      comments: [{ body: `already reported (${RUN_URL}5)` }],
    });

    await reportCanary({ github, context });

    expect(createComment).toHaveBeenCalledTimes(1);
  });

  it("closes the open canary issue after a passing run", async () => {
    const { github, create, update, createComment } = setup({
      jobs: [{ name: "validation / unit tests", conclusion: "success" }],
      openIssues: [{ number: 7, body: `old report\n${MARKER}` }],
    });

    await reportCanary({ github, context });

    expect(create).not.toHaveBeenCalled();
    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        issue_number: 7,
        body: expect.stringContaining("passed; closing this issue"),
      }),
    );
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ issue_number: 7, state: "closed" }),
    );
  });

  it("does nothing after a passing run with no open canary issue", async () => {
    const { github, create, update, createComment } = setup({
      jobs: [{ name: "validation / unit tests", conclusion: "success" }],
      openIssues: [{ number: 8, body: "unrelated issue" }],
    });

    await reportCanary({ github, context });

    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
  });

  it("ignores non-scheduled CI runs", async () => {
    const { github, create } = setup({
      jobs: [{ name: "validation / unit tests", conclusion: "failure" }],
    });
    const pushContext = {
      ...context,
      payload: {
        workflow_run: { ...context.payload.workflow_run, event: "push" },
      },
    };

    await reportCanary({ github, context: pushContext });

    expect(create).not.toHaveBeenCalled();
  });
});
