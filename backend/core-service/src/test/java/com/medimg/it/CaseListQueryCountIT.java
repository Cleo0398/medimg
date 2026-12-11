package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.sql.Connection;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;

import javax.sql.DataSource;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.JdbcTemplate;

import com.medimg.support.IntegrationTest;

import tools.jackson.databind.JsonNode;

/**
 * The cases list costs a fixed number of statements however many cases a page holds. Every statement the application
 * prepares on a request thread is counted, whatever issues it (JPA, JDBC, native). The server runs requests on virtual
 * threads named {@code tomcat-handler-*}, which tells them apart from the background jobs.
 */
@Import(CaseListQueryCountIT.CountingDataSource.class)
class CaseListQueryCountIT extends IntegrationTest {

    private static final int FULL_CASES = 28;
    private static final String[] STATUSES = {"QUEUED", "RUNNING", "DONE", "FAILED", "CANCELLED"};
    private static final Instant BASE = Instant.now().minus(2, ChronoUnit.DAYS).truncatedTo(ChronoUnit.SECONDS);

    private static final Set<String> PATIENT_KEYS = Set.of("id", "code", "birthYear", "sex", "note", "studyCount",
            "createdAt", "sample");
    private static final Set<String> NEW_KEYS = Set.of("latestStudy", "lastAiRun");

    /** SQL prepared on request threads while {@link #counting} is set. */
    static final List<String> STATEMENTS = new CopyOnWriteArrayList<>();
    static volatile boolean counting;

    @Autowired
    JdbcTemplate jdbc;

    private String modelId;

    @AfterEach
    void retireTestModel() {
        if (modelId != null) {
            jdbc.update("update ai_model set status = 'RETIRED' where id = ?::uuid", modelId);
        }
    }

    @Test
    void theListCostsTheSameNumberOfStatementsForFiveCasesAsForThirty() {
        String doctor = login("doctor");
        Map<String, Integer> index = seed(doctor);

        get("/patients?size=5", doctor); // the first call also warms the security path
        List<String> five = countedGet("/patients?size=5", doctor);
        List<String> thirty = countedGet("/patients?size=30", doctor);

        assertThat(thirty).as("statements for 30 cases: %s", thirty).hasSameSizeAs(five);
        assertThat(thirty).as("statements: %s", thirty).hasSizeLessThanOrEqualTo(8);
        assertThat(get("/patients?size=30", doctor).body().get("content")).hasSize(30);
        assertThat(index).hasSize(FULL_CASES + 2);
    }

    @Test
    void everyCaseCarriesItsLatestStudyAndLastRunAndNothingElseIsNew() {
        String doctor = login("doctor");
        Map<String, Integer> index = seed(doctor);

        JsonNode content = get("/patients?size=30", doctor).body().get("content");

        assertThat(content).hasSize(30);
        for (JsonNode p : content) {
            assertThat(fieldNames(p)).as("keys of %s", p.get("code").asString())
                    .containsExactlyInAnyOrderElementsOf(union(PATIENT_KEYS, NEW_KEYS));
            Integer i = index.get(p.get("code").asString());
            assertThat(i).as("a seeded case").isNotNull();
            if (i == FULL_CASES + 1) {
                assertThat(p.get("studyCount").asLong()).isZero();
                assertThat(p.get("latestStudy").isNull()).isTrue();
                assertThat(p.get("lastAiRun").isNull()).isTrue();
            } else if (i == FULL_CASES) {
                // a CT volume: no thumbnail, no run
                assertThat(p.get("latestStudy").get("modality").asString()).isEqualTo("CT");
                assertThat(p.get("latestStudy").get("bodyPart").isNull()).isTrue();
                assertThat(p.get("latestStudy").get("thumbnailUrl").isNull()).isTrue();
                assertThat(p.get("lastAiRun").isNull()).isTrue();
            } else {
                assertThat(p.get("studyCount").asLong()).isEqualTo(2);
                JsonNode latest = p.get("latestStudy");
                assertThat(fieldNames(latest)).containsExactlyInAnyOrder("modality", "bodyPart", "thumbnailUrl");
                assertThat(latest.get("modality").asString()).isEqualTo("DX");
                assertThat(latest.get("bodyPart").asString()).isEqualTo("CHEST");
                if (i == FULL_CASES - 1) {
                    // the first series of the latest study has no thumbnail, so the study has none
                    assertThat(latest.get("thumbnailUrl").isNull()).isTrue();
                } else {
                    assertThat(latest.get("thumbnailUrl").asString()).startsWith("http").contains("thumbs/thumb-" + i + ".png");
                }
                JsonNode run = p.get("lastAiRun");
                assertThat(fieldNames(run)).containsExactlyInAnyOrder("status", "at");
                assertThat(run.get("status").asString()).isEqualTo(STATUSES[i % STATUSES.length]);
                assertThat(Instant.parse(run.get("at").asString())).isEqualTo(expectedAt(i));
            }
        }
    }

    @Test
    void theCaseDetailCarriesTheLastRunToo() {
        String doctor = login("doctor");
        Map<String, Integer> index = seed(doctor);
        String code = index.entrySet().stream().filter(e -> e.getValue() == 2).findFirst().orElseThrow().getKey();
        String id = get("/patients?q=" + code, doctor).body().get("content").get(0).get("id").asString();

        JsonNode detail = get("/patients/" + id, doctor).body();

        assertThat(fieldNames(detail)).containsExactlyInAnyOrderElementsOf(union(PATIENT_KEYS, NEW_KEYS));
        assertThat(detail.get("lastAiRun").get("status").asString()).isEqualTo("DONE");
        assertThat(detail.get("latestStudy").get("modality").asString()).isEqualTo("DX");
    }

    @Test
    void aResearcherAndADoctorSeeTheSameFields() {
        String doctor = login("doctor");
        seed(doctor);

        JsonNode asDoctor = get("/patients?size=30", doctor).body().get("content");
        JsonNode asResearcher = get("/patients?size=30", login("researcher")).body().get("content");

        assertThat(asResearcher).hasSameSizeAs(asDoctor);
        for (int k = 0; k < asDoctor.size(); k++) {
            JsonNode d = asDoctor.get(k);
            JsonNode r = asResearcher.get(k);
            assertThat(fieldNames(r)).isEqualTo(fieldNames(d));
            assertThat(r.get("code")).isEqualTo(d.get("code"));
            assertThat(r.get("lastAiRun")).isEqualTo(d.get("lastAiRun"));
            assertThat(r.get("latestStudy").isNull()).isEqualTo(d.get("latestStudy").isNull());
            if (!d.get("latestStudy").isNull()) {
                assertThat(r.get("latestStudy").get("modality")).isEqualTo(d.get("latestStudy").get("modality"));
                assertThat(r.get("latestStudy").get("bodyPart")).isEqualTo(d.get("latestStudy").get("bodyPart"));
                assertThat(location(r.get("latestStudy").get("thumbnailUrl")))
                        .isEqualTo(location(d.get("latestStudy").get("thumbnailUrl")));
            }
        }
    }

    private static Instant expectedAt(int i) {
        Instant queued = BASE.plusSeconds(300);
        return switch (STATUSES[i % STATUSES.length]) {
            case "QUEUED" -> queued;
            case "RUNNING" -> queued.plusSeconds(5);
            default -> queued.plusSeconds(60);
        };
    }

    /** Host and path of a URL, without the signature that differs from one request to the next. */
    private static String location(JsonNode url) {
        if (url == null || url.isNull()) {
            return null;
        }
        URI u = URI.create(url.asString());
        return u.getHost() + ":" + u.getPort() + u.getPath();
    }

    private static Set<String> fieldNames(JsonNode n) {
        Set<String> names = new TreeSet<>();
        n.propertyNames().forEach(names::add);
        return names;
    }

    private static Set<String> union(Set<String> a, Set<String> b) {
        Set<String> all = new TreeSet<>(a);
        all.addAll(b);
        return all;
    }

    private List<String> countedGet(String path, String token) {
        STATEMENTS.clear();
        counting = true;
        try {
            assertThat(get(path, token).status()).isEqualTo(200);
        } finally {
            counting = false;
        }
        return new ArrayList<>(STATEMENTS);
    }

    /**
     * Thirty cases, the newest being: 28 with two studies each (the latest holds two series, the first with a
     * thumbnail) and three jobs, one with a CT volume only, and one with no study. Returns each case's code and its
     * index: 0..27 full, 28 the CT case, 29 the case with no study.
     */
    private Map<String, Integer> seed(String doctor) {
        modelId = UUID.randomUUID().toString();
        jdbc.update("""
                insert into ai_model (id, code, version, name, task, input_types, modality, labels, status)
                values (?::uuid, ?, '1.0', 'IT model', 'CLASSIFICATION_2D', 'IMAGE_2D', null, '["A"]', 'RETIRED')
                """, modelId, "it-" + modelId.substring(0, 8));
        Map<String, Integer> index = new HashMap<>();
        // the oldest of the thirty first, so that the first five of a page are full cases
        index.put(newCase(doctor), FULL_CASES + 1);
        String ct = newCase(doctor);
        index.put(ct, FULL_CASES);
        UUID ctStudy = UUID.randomUUID();
        insertStudy(ctStudy, ct, "NIFTI", "CT", null, BASE.plusSeconds(100));
        insertSeries(ctStudy, "CT", null, BASE.plusSeconds(100));
        for (int i = FULL_CASES - 1; i >= 0; i--) {
            String code = newCase(doctor);
            index.put(code, i);
            UUID older = UUID.randomUUID();
            UUID newer = UUID.randomUUID();
            insertStudy(older, code, "IMAGE_2D", "DX", "CHEST", BASE);
            UUID olderSeries = insertSeries(older, "DX", "thumbs/old-" + i + ".png", BASE);
            insertStudy(newer, code, "IMAGE_2D", "DX", "CHEST", BASE.plusSeconds(200));
            // the first series of the latest study lists first; the last case's one has no thumbnail
            insertSeries(newer, "DX", i == FULL_CASES - 1 ? null : "thumbs/thumb-" + i + ".png", BASE.plusSeconds(200));
            UUID newerSeries = insertSeries(newer, "DX", "thumbs/second-" + i + ".png", BASE.plusSeconds(201));
            insertJob(older, olderSeries, "DONE", BASE.plusSeconds(10), BASE.plusSeconds(11), BASE.plusSeconds(20));
            insertJob(newer, newerSeries, "FAILED", BASE.plusSeconds(210), BASE.plusSeconds(211), BASE.plusSeconds(220));
            Instant queued = BASE.plusSeconds(300);
            String status = STATUSES[i % STATUSES.length];
            insertJob(newer, newerSeries, status, queued, "QUEUED".equals(status) ? null : queued.plusSeconds(5),
                    List.of("DONE", "FAILED", "CANCELLED").contains(status) ? queued.plusSeconds(60) : null);
        }
        return index;
    }

    private String newCase(String doctor) {
        Response created = post("/patients", doctor, Map.of("note", "qc"));
        assertThat(created.status()).isEqualTo(201);
        return created.body().get("code").asString();
    }

    private void insertStudy(UUID id, String code, String inputType, String modality, String bodyPart, Instant at) {
        jdbc.update("""
                insert into study (id, patient_id, input_type, modality, body_part, created_at)
                values (?::uuid, (select id from patient where code = ?), ?, ?, ?, ?)
                """, id.toString(), code, inputType, modality, bodyPart, Timestamp.from(at));
    }

    private UUID insertSeries(UUID study, String modality, String thumbnailKey, Instant at) {
        UUID id = UUID.randomUUID();
        jdbc.update("""
                insert into series (id, study_id, modality, num_images, thumbnail_uri, created_at)
                values (?::uuid, ?::uuid, ?, 1, ?, ?)
                """, id.toString(), study.toString(), modality, thumbnailKey, Timestamp.from(at));
        return id;
    }

    private void insertJob(UUID study, UUID series, String status, Instant queued, Instant started, Instant finished) {
        jdbc.update("""
                insert into prediction_job (id, study_id, series_id, model_id, status, queued_at, started_at, finished_at)
                values (?::uuid, ?::uuid, ?::uuid, ?::uuid, ?, ?, ?, ?)
                """, UUID.randomUUID().toString(), study.toString(), series.toString(), modelId, status,
                Timestamp.from(queued), started == null ? null : Timestamp.from(started),
                finished == null ? null : Timestamp.from(finished));
    }

    /** Wraps the application's data source so that the statements of request threads are recorded. */
    @TestConfiguration
    static class CountingDataSource {

        @Bean
        static BeanPostProcessor countingDataSourcePostProcessor() {
            return new BeanPostProcessor() {
                @Override
                public Object postProcessAfterInitialization(Object bean, String beanName) {
                    if (!(bean instanceof DataSource ds) || Proxy.isProxyClass(bean.getClass())) {
                        return bean;
                    }
                    return Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {DataSource.class},
                            (proxy, method, args) -> {
                                Object result = invoke(ds, method, args);
                                return result instanceof Connection c ? countingConnection(c) : result;
                            });
                }
            };
        }

        private static Connection countingConnection(Connection delegate) {
            InvocationHandler handler = (proxy, method, args) -> {
                String name = method.getName();
                if (counting && Thread.currentThread().getName().startsWith("tomcat-handler-")
                        && (name.equals("prepareStatement") || name.equals("prepareCall") || name.equals("createStatement"))) {
                    STATEMENTS.add(name + (args != null && args.length > 0 ? " " + args[0] : ""));
                }
                return invoke(delegate, method, args);
            };
            return (Connection) Proxy.newProxyInstance(CountingDataSource.class.getClassLoader(),
                    new Class<?>[] {Connection.class}, handler);
        }

        private static Object invoke(Object target, Method method, Object[] args) throws Throwable {
            try {
                return method.invoke(target, args);
            } catch (InvocationTargetException e) {
                throw e.getCause();
            }
        }
    }
}
