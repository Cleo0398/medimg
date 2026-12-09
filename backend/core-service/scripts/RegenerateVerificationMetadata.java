import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Rebuilds gradle/verification-metadata.xml from scratch and refreshes the wrapper's distributionSha256Sum.
 *
 * <p>Run from backend/core-service, the same on Windows and Linux: {@code java scripts/RegenerateVerificationMetadata.java}.
 * It (1) reads the published SHA-256 of the Gradle distribution named in gradle-wrapper.properties and writes it as
 * distributionSha256Sum, (2) empties the list of components and keeps the configuration block, then (3) lets Gradle
 * resolve every configuration in write mode, which records the SHA-256 of every file it downloads. Gradle runs twice,
 * each time in an empty temporary Gradle home: once as the CI build resolves and once as the Docker image does (through
 * the mirror), so a file that the servers serve with different bytes keeps both sums. Review the diff
 * before you commit: every changed entry must belong to a version that the bump brought in.
 */
public class RegenerateVerificationMetadata {
    private static final String ALLOWED_HOST_PREFIX = "https://services.gradle.org/distributions/";
    private static final Path PROPERTIES = Path.of("gradle/wrapper/gradle-wrapper.properties");
    private static final Path METADATA = Path.of("gradle/verification-metadata.xml");

    public static void main(String[] args) throws Exception {
        try {
            String wrapperSum = refreshWrapperSum();
            resetComponents();
            // Two passes, each in an empty Gradle home so that every file is downloaded and hashed again: once as the
            // CI build resolves (plugin portal, Maven Central) and once as the Docker image does (the mirror first).
            // A file whose bytes differ between the servers keeps both sums (also-trust).
            for (boolean mirror : new boolean[] {false, true}) {
                int exit = runGradle(mirror);
                if (exit != 0) {
                    System.err.println("Gradle exited with " + exit + "; the list in " + METADATA + " is not complete.");
                    System.exit(exit);
                }
            }
            System.out.println("distributionSha256Sum: " + wrapperSum);
            System.out.println("components written: " + countMatches("<component "));
            System.out.println("entries with also-trust: " + countMatches("<also-trust "));
        } catch (IllegalStateException | IOException e) {
            System.err.println("error: " + e.getMessage());
            System.exit(1);
        }
    }

    /** Step 1: the published checksum of the distribution, written into the wrapper properties. */
    static String refreshWrapperSum() throws IOException, InterruptedException {
        if (!Files.exists(PROPERTIES)) {
            throw new IllegalStateException(PROPERTIES + " not found; run this from backend/core-service");
        }
        String text = Files.readString(PROPERTIES, StandardCharsets.UTF_8);
        Matcher url = Pattern.compile("(?m)^distributionUrl=(.*?)\r?$").matcher(text);
        if (!url.find()) {
            throw new IllegalStateException("no distributionUrl in " + PROPERTIES);
        }
        String distribution = url.group(1).replace("\\:", ":");
        if (!distribution.startsWith(ALLOWED_HOST_PREFIX)) {
            throw new IllegalStateException("refusing distributionUrl " + distribution + ": it must start with " + ALLOWED_HOST_PREFIX);
        }
        HttpClient client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NORMAL)
                .connectTimeout(Duration.ofSeconds(30)).build();
        HttpRequest request = HttpRequest.newBuilder(URI.create(distribution + ".sha256"))
                .timeout(Duration.ofSeconds(30)).GET().build();
        HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            throw new IllegalStateException("GET " + distribution + ".sha256 answered HTTP " + response.statusCode());
        }
        String sum = response.body().strip();
        if (!sum.matches("[0-9a-f]{64}")) {
            throw new IllegalStateException("the published checksum is not 64 lowercase hex characters");
        }
        Matcher old = Pattern.compile("(?m)^distributionSha256Sum=(.*?)\r?$").matcher(text);
        String before = old.find() ? old.group(1) : "(none)";
        String eol = text.contains("\r\n") ? "\r\n" : "\n";
        String line = "distributionSha256Sum=" + sum;
        String updated = old.reset().find()
                ? old.replaceFirst(Matcher.quoteReplacement(line))
                : text.replaceFirst("(?m)^distributionUrl=", Matcher.quoteReplacement(line + eol + "distributionUrl="));
        Files.writeString(PROPERTIES, updated, StandardCharsets.UTF_8);
        System.out.println("distributionSha256Sum before: " + before);
        System.out.println("distributionSha256Sum after:  " + sum);
        return sum;
    }

    /** Step 2: keep everything except the components, so Gradle cannot merge stale entries. */
    static void resetComponents() throws IOException {
        if (!Files.exists(METADATA)) {
            throw new IllegalStateException(METADATA + " not found; seed it once with "
                    + "'gradlew --write-verification-metadata sha256 help' and add the two trust lines");
        }
        String text = Files.readString(METADATA, StandardCharsets.UTF_8);
        if (!text.contains("<configuration>")) {
            throw new IllegalStateException(METADATA + " has no <configuration> block");
        }
        String eol = text.contains("\r\n") ? "\r\n" : "\n";
        Matcher components = Pattern.compile("(?s)<components>.*?</components>").matcher(text);
        String reset = "<components>" + eol + "   </components>";
        String updated = components.find() ? components.replaceFirst(Matcher.quoteReplacement(reset))
                : text.replace("</verification-metadata>", "   " + reset + eol + "</verification-metadata>");
        Files.writeString(METADATA, updated, StandardCharsets.UTF_8);
    }

    /** Step 3: Gradle resolves everything and writes the checksums, in a Gradle home that starts empty. */
    static int runGradle(boolean mirror) throws IOException, InterruptedException {
        Path home = Files.createTempDirectory("verification-gradle-home-");
        try {
            List<String> command = new ArrayList<>();
            if (System.getProperty("os.name").toLowerCase().contains("win")) {
                command.addAll(List.of("cmd", "/c", Path.of("gradlew.bat").toAbsolutePath().toString()));
            } else {
                command.add("./gradlew");
            }
            if (mirror) {
                command.addAll(List.of("--init-script", "gradle/central-mirror.init.gradle.kts"));
            }
            command.addAll(List.of("--gradle-user-home", home.toString(), "--no-daemon", "-Dorg.gradle.jvmargs=-Xmx512m",
                    "--write-verification-metadata", "sha256", "help"));
            System.out.println("Gradle pass " + (mirror ? "with" : "without") + " the mirror, home " + home);
            ProcessBuilder builder = new ProcessBuilder(command).inheritIO();
            builder.environment().put("GRADLE_USER_HOME", home.toString());
            return builder.start().waitFor();
        } finally {
            try {
                deleteTree(home);
            } catch (IOException e) {
                // A failed cleanup must not change the result of the run.
                System.err.println("could not delete " + home + ": " + e.getMessage());
            }
        }
    }

    static void deleteTree(Path root) throws IOException {
        try (var paths = Files.walk(root)) {
            for (Path path : paths.sorted(Comparator.reverseOrder()).toList()) {
                path.toFile().setWritable(true);
                Files.deleteIfExists(path);
            }
        }
    }

    static long countMatches(String text) throws IOException {
        Matcher m = Pattern.compile(Pattern.quote(text)).matcher(Files.readString(METADATA, StandardCharsets.UTF_8));
        long n = 0;
        while (m.find()) {
            n++;
        }
        return n;
    }
}
