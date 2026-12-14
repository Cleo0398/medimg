package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;

import com.medimg.support.IntegrationTest;

class RefreshTokenRaceIT extends IntegrationTest {

    @Autowired
    JdbcTemplate jdbc;

    /**
     * The token's row is held by the test, so that both refreshes are certainly in flight at the same time: they
     * are released together, and only one of them may rotate the token. The other one sees it as already rotated,
     * which is theft.
     */
    @Test
    void ofTwoParallelRefreshesOfOneTokenExactlyOneSucceedsAndTheOtherCountsAsReuse() throws Exception {
        String username = uniqueUsername("race");
        Session session = createActiveUser(username, "DOCTOR");
        String userId = session.user().get("id").asString();
        String token = session.refreshToken();

        ExecutorService pool = Executors.newFixedThreadPool(2);
        List<Integer> statuses = new ArrayList<>();
        String newToken = null;
        try (Connection holder = superuserConnection()) {
            holder.setAutoCommit(false);
            holdRows(holder, userId);
            CountDownLatch go = new CountDownLatch(1);
            Callable<Response> refresh = () -> {
                go.await();
                return post("/auth/refresh", null, Map.of("refreshToken", token));
            };
            Future<Response> a = pool.submit(refresh);
            Future<Response> b = pool.submit(refresh);
            go.countDown();

            // a refresh locks the user's row and then the token's: the first request holds the user row and waits for
            // the token row held here, the second waits for the user row. Only when both are stuck is the row released
            await().atMost(Duration.ofSeconds(15)).until(() ->
                    waitingOn("transactionid", "refresh_token") >= 1 && waitingOn("transactionid", "app_user") >= 1);
            holder.commit();

            for (Future<Response> f : List.of(a, b)) {
                Response r = f.get(30, TimeUnit.SECONDS);
                statuses.add(r.status());
                if (r.status() == 200) {
                    newToken = r.body().get("refreshToken").asString();
                }
            }
        } finally {
            pool.shutdownNow();
        }

        Collections.sort(statuses);
        assertThat(statuses).containsExactly(200, 401);
        await().atMost(Duration.ofSeconds(5)).until(() -> jdbc.queryForObject(
                "select count(*) from audit_log where action = 'REFRESH_TOKEN_REUSE' and username = ?",
                Long.class, username) == 1);
        // the reuse ended every session, the token that was just issued included
        assertThat(post("/auth/refresh", null, Map.of("refreshToken", newToken)).status()).isEqualTo(401);
        // no token is written to the audit log
        assertThat(jdbc.queryForObject("select count(*) from audit_log where username = ? and detail::text like ?",
                Long.class, username, "%" + token + "%")).isZero();
    }

    /**
     * A refresh that is queued first and a logout of the same token behind it: the refresh rotates the token, and the
     * logout must leave it rotated, so that presenting it again is still a replay.
     */
    @Test
    void aLogoutQueuedBehindARefreshLeavesTheTokenRotatedSoThatAReplayIsReuse() throws Exception {
        String username = uniqueUsername("race");
        Session session = createActiveUser(username, "DOCTOR");
        String token = session.refreshToken();

        ExecutorService pool = Executors.newFixedThreadPool(2);
        try (Connection holder = superuserConnection()) {
            holder.setAutoCommit(false);
            holdRows(holder, session.user().get("id").asString());
            Future<Response> refresh = pool.submit(() -> post("/auth/refresh", null, Map.of("refreshToken", token)));
            await().atMost(Duration.ofSeconds(15)).until(() -> waitingOn("transactionid", "refresh_token") >= 1);
            // the lock queue is first come, first served: the logout comes after the refresh
            Future<Response> logout = pool.submit(() -> post("/auth/logout", null, Map.of("refreshToken", token)));
            await().atMost(Duration.ofSeconds(15)).until(() -> waitingOn("tuple", "refresh_token") >= 1);
            holder.commit();

            assertThat(refresh.get(30, TimeUnit.SECONDS).status()).isEqualTo(200);
            assertThat(logout.get(30, TimeUnit.SECONDS).status()).isEqualTo(204);
        } finally {
            pool.shutdownNow();
        }

        assertThat(post("/auth/refresh", null, Map.of("refreshToken", token)).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() -> jdbc.queryForObject(
                "select count(*) from audit_log where action = 'REFRESH_TOKEN_REUSE' and username = ?",
                Long.class, username) == 1);
    }

    private static void holdRows(Connection holder, String userId) throws SQLException {
        try (Statement st = holder.createStatement()) {
            st.execute("SET LOCAL search_path = medimg");
        }
        try (PreparedStatement ps = holder.prepareStatement("SELECT id FROM refresh_token WHERE user_id = ?::uuid FOR UPDATE")) {
            ps.setString(1, userId);
            ps.executeQuery().close();
        }
    }

    /**
     * Backends running a statement on {@code table} that wait for the given lock event: the first waiter for a row
     * waits for the transaction that holds it ({@code transactionid}), the ones behind it queue on the row's lock
     * ({@code tuple}).
     */
    private static long waitingOn(String waitEvent, String table) throws SQLException {
        try (Connection c = superuserConnection();
                PreparedStatement ps = c.prepareStatement("""
                        select count(*) from pg_stat_activity
                        where datname = current_database() and wait_event_type = 'Lock' and wait_event = ?
                          and query ilike ?
                        """)) {
            ps.setString(1, waitEvent);
            ps.setString(2, "%" + table + "%");
            try (ResultSet rs = ps.executeQuery()) {
                rs.next();
                return rs.getLong(1);
            }
        }
    }
}
