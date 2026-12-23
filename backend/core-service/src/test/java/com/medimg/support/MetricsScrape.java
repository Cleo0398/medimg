package com.medimg.support;

import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * A parsed Prometheus text exposition, with the rules every label must keep. The rules are the ones the stack check
 * applies to the scrape of the running containers, so a pull request fails here before it fails there.
 */
public final class MetricsScrape {

    /** One sample line: the series name, its labels and its value. */
    public record Sample(String name, Map<String, String> labels, double value) {
    }

    private static final Pattern SAMPLE =
            Pattern.compile("^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\\{(.*)})?\\s+(\\S+)(?:\\s+-?\\d+)?$");
    private static final Pattern LABEL =
            Pattern.compile("([a-zA-Z_][a-zA-Z0-9_]*)=\"((?:[^\"\\\\]|\\\\.)*)\"\\s*(?:,|$)");
    private static final Pattern UUID_VALUE =
            Pattern.compile("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");
    private static final Pattern IPV4_VALUE = Pattern.compile("(?<![\\w.])(?:\\d{1,3}\\.){3}\\d{1,3}(?![\\w.])");
    private static final Pattern IPV6_VALUE = Pattern.compile(
            "(?<![\\w:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|[0-9a-fA-F:]*::[0-9a-fA-F:]*)(?![\\w:])");
    private static final Pattern EMAIL_VALUE = Pattern.compile("[^@\\s\"]+@[^@\\s\"]+\\.[A-Za-z]{2,}");
    private static final Pattern MODEL = Pattern.compile("[A-Za-z0-9._-]{1,50}");

    /** Seeds shorter than this are too common to tell anything. */
    private static final int MIN_SEED = 4;

    private static final Set<String> STREAMS = Set.of("ai.jobs.cpu", "ai.jobs.gpu", "imaging.jobs", "ai.results",
            "imaging.results", "ai.results.dlq", "imaging.results.dlq");
    private static final Set<String> GROUPS = Set.of("ai-workers", "ingest-workers", "core", "core-imaging");
    private static final Set<String> ALLOWED_LABELS =
            Set.of("state", "model", "model_version", "outcome", "stream", "group", "kind", "queue", "le");
    private static final List<String> HISTOGRAMS = List.of("medimg_ai_job_wait_seconds",
            "medimg_ai_job_duration_seconds", "medimg_ingest_duration_seconds");
    private static final List<String> HISTOGRAM_SUFFIXES = List.of("_bucket", "_count", "_sum", "_max");

    /** Closed value sets by metric, then label. */
    private static final Map<String, Map<String, Set<String>>> CLOSED = Map.ofEntries(
            Map.entry("medimg_ai_jobs", Map.of("state", Set.of("queued", "running"))),
            Map.entry("medimg_ai_jobs_finished_total", Map.of("outcome", Set.of("done", "failed", "cancelled"))),
            Map.entry("medimg_ai_job_duration_seconds", Map.of("outcome", Set.of("done", "failed", "cancelled"))),
            Map.entry("medimg_ingest_jobs", Map.of("state", Set.of("waiting", "processing"))),
            Map.entry("medimg_ingest_jobs_finished_total", Map.of("outcome", Set.of("ready", "failed"))),
            Map.entry("medimg_ingest_duration_seconds", Map.of("outcome", Set.of("ready", "failed"))),
            Map.entry("medimg_stream_length", Map.of("stream", STREAMS)),
            Map.entry("medimg_stream_trimmed_total", Map.of("stream", Set.of("ai.jobs.cpu", "ai.jobs.gpu",
                    "imaging.jobs", "ai.results", "imaging.results", "ai.results.dlq", "imaging.results.dlq"))),
            Map.entry("medimg_stream_backlog", Map.of("stream", STREAMS, "group", GROUPS, "state",
                    Set.of("undelivered", "pending"))),
            Map.entry("medimg_workers_alive", Map.of("kind", Set.of("cpu", "gpu", "ingest", "other"))),
            Map.entry("medimg_workers_paused", Map.of("queue", Set.of("ai", "ingest"))));

    private final String text;
    private final List<Sample> samples;

    private MetricsScrape(String text, List<Sample> samples) {
        this.text = text;
        this.samples = samples;
    }

    /** Parses the text; a line that is neither a comment nor a readable sample makes it fail. */
    public static MetricsScrape parse(String text) {
        List<Sample> samples = new ArrayList<>();
        List<String> unreadable = new ArrayList<>();
        String[] lines = text.split("\n");
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i].trim();
            if (line.isEmpty() || line.startsWith("#")) {
                continue;
            }
            Sample sample = sample(line);
            if (sample == null) {
                unreadable.add("line " + (i + 1) + ": " + line.substring(0, Math.min(line.length(), 80)));
            } else {
                samples.add(sample);
            }
        }
        if (!unreadable.isEmpty()) {
            throw new IllegalArgumentException("Not Prometheus text: " + unreadable);
        }
        return new MetricsScrape(text, samples);
    }

    private static Sample sample(String line) {
        Matcher m = SAMPLE.matcher(line);
        if (!m.matches()) {
            return null;
        }
        Map<String, String> labels = new LinkedHashMap<>();
        String raw = m.group(2) == null ? "" : m.group(2);
        if (!raw.isEmpty()) {
            Matcher l = LABEL.matcher(raw);
            while (l.find()) {
                labels.put(l.group(1), l.group(2));
            }
            if (!LABEL.matcher(raw).replaceAll("").isBlank()) {
                return null;
            }
        }
        Double value = value(m.group(3));
        return value == null ? null : new Sample(m.group(1), labels, value);
    }

    private static Double value(String raw) {
        return switch (raw) {
            case "NaN" -> Double.NaN;
            case "+Inf", "Inf" -> Double.POSITIVE_INFINITY;
            case "-Inf" -> Double.NEGATIVE_INFINITY;
            default -> {
                try {
                    yield Double.parseDouble(raw);
                } catch (NumberFormatException e) {
                    yield null;
                }
            }
        };
    }

    public String text() {
        return text;
    }

    public List<Sample> samples() {
        return samples;
    }

    /** The samples of {@code name} whose labels contain every given pair (alternating key, value). */
    public List<Sample> find(String name, String... labelPairs) {
        return samples.stream().filter(s -> s.name().equals(name)).filter(s -> {
            for (int i = 0; i < labelPairs.length; i += 2) {
                if (!labelPairs[i + 1].equals(s.labels().get(labelPairs[i]))) {
                    return false;
                }
            }
            return true;
        }).toList();
    }

    /** The value of the single sample matching, or empty when there is none. */
    public Optional<Double> value(String name, String... labelPairs) {
        List<Sample> found = find(name, labelPairs);
        if (found.size() > 1) {
            throw new IllegalStateException("Several series match " + name + " " + List.of(labelPairs));
        }
        return found.stream().findFirst().map(Sample::value);
    }

    /** The value, or 0 when the series is absent: for before-and-after deltas. */
    public double valueOrZero(String name, String... labelPairs) {
        return value(name, labelPairs).orElse(0.0);
    }

    /**
     * Describes every label of the whole scrape that holds a UUID, an IP address, an e-mail address or one of the
     * {@code seeds}. The description names the series, the label and the kind of match, never the value. An empty
     * list means the scrape is free of them.
     */
    public List<String> labelViolations(Collection<String> seeds) {
        List<String> usable = seeds.stream().filter(s -> s.length() >= MIN_SEED).toList();
        List<String> violations = new ArrayList<>();
        for (Sample sample : samples) {
            for (Map.Entry<String, String> label : sample.labels().entrySet()) {
                String found = kindOfMatch(label.getValue(), usable);
                String violation = sample.name() + ": label " + label.getKey() + " holds a value that matches " + found;
                if (found != null && !violations.contains(violation)) {
                    violations.add(violation);
                }
            }
        }
        return violations;
    }

    private static String kindOfMatch(String value, List<String> seeds) {
        if (UUID_VALUE.matcher(value).find()) {
            return "uuid";
        } else if (IPV4_VALUE.matcher(value).find()) {
            return "ipv4";
        } else if (IPV6_VALUE.matcher(value).find()) {
            return "ipv6";
        } else if (EMAIL_VALUE.matcher(value).find()) {
            return "email";
        }
        return seeds.stream().anyMatch(value::contains) ? "seed" : null;
    }

    /** Label names outside the allow-list, and values outside their closed sets, on the {@code medimg_*} series. */
    public List<String> medimgLabelViolations() {
        List<String> violations = new ArrayList<>();
        for (Sample sample : samples) {
            if (!sample.name().startsWith("medimg_")) {
                continue;
            }
            String base = family(sample.name());
            for (Map.Entry<String, String> label : sample.labels().entrySet()) {
                String key = label.getKey();
                String value = label.getValue();
                if (!ALLOWED_LABELS.contains(key)) {
                    violations.add(sample.name() + ": label name " + key + " is not allowed");
                } else if (key.equals("model") || key.equals("model_version")) {
                    if (!MODEL.matcher(value).matches()) {
                        violations.add(sample.name() + ": " + key + " is not a plain model code or version");
                    }
                } else if (!key.equals("le")) {
                    Set<String> closed = CLOSED.getOrDefault(base, Map.of()).get(key);
                    if (closed == null) {
                        violations.add(sample.name() + ": label " + key + " has no closed set for this metric");
                    } else if (!closed.contains(value)) {
                        violations.add(sample.name() + ": " + key + "=" + value + " is outside its closed set");
                    }
                }
            }
        }
        return violations;
    }

    /** A histogram's _bucket, _count, _sum and _max series belong to the histogram. */
    private static String family(String name) {
        for (String suffix : HISTOGRAM_SUFFIXES) {
            if (name.endsWith(suffix) && HISTOGRAMS.contains(name.substring(0, name.length() - suffix.length()))) {
                return name.substring(0, name.length() - suffix.length());
            }
        }
        return name;
    }
}
