# A plugin in its own Python process. jade brings the jade_plugin module along; the rest is the standard library.
# Packages have to be installed in the Python that "command" in plugin.json starts, so say so to the user.
# stdout belongs to the protocol: print only with file=sys.stderr.
import statistics

from jade_plugin import Plugin

plugin = Plugin("me/stats")


def describe(input, ctx):
    numbers = input.get("numbers")
    if not isinstance(numbers, list) or not numbers or not all(isinstance(n, (int, float)) for n in numbers):
        return {"content": "numbers must be a list with at least one number", "isError": True}
    return f"n={len(numbers)} mean={statistics.fmean(numbers):g} median={statistics.median(numbers):g} stdev={statistics.pstdev(numbers):g}"


def gate(call):
    # A gate sees only the fields in reads
    if call["name"] == "number_stats" and len(call["input"].get("numbers") or []) > 10_000:
        return {"decision": "deny", "reason": "Too many numbers for one call; write a script instead."}
    return {"decision": "abstain"}


@plugin.session
def session(ctx):
    ctx.tool(
        "number_stats",
        "Returns count, mean, median and standard deviation of a list of numbers.",
        {
            "type": "object",
            "properties": {"numbers": {"type": "array", "items": {"type": "number"}}},
            "required": ["numbers"],
            "additionalProperties": False,
        },
        effect="read",
        execute=describe,
        concurrency="safe",
        idempotent=True,
    )
    ctx.hook("gate", "tool.gate", gate, reads=["name", "input"])


plugin.run()
