// Chainlink Functions source — GitHub Milestone closed check
// args[0] = repo owner   (e.g. "octocat")
// args[1] = repo name    (e.g. "Hello-World")
// args[2] = milestone number as string (e.g. "1")
//
// Returns bytes("1") if the milestone has a non-null closed_at, bytes("0") otherwise.

const [owner, repo, number] = args;

const url =
  `https://api.github.com/repos/${owner}/${repo}/milestones/${number}`;

const response = await Functions.makeHttpRequest({
  url,
  headers: { "User-Agent": "chainlink-functions" },
});

if (response.error) {
  throw new Error(`HTTP error: ${response.status}`);
}

const closed = response.data.closed_at !== null &&
               response.data.closed_at !== undefined &&
               response.data.closed_at !== "";

return Functions.encodeString(closed ? "1" : "0");
