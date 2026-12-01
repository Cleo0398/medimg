package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

import com.medimg.support.IntegrationTest;

class SettingsIT extends IntegrationTest {

    @Test
    void everySignedInRoleGetsTheZoneInWhichTheServerCountsDays() {
        for (String user : new String[] {"doctor", "researcher", "admin"}) {
            Response settings = get("/settings", login(user));
            assertThat(settings.status()).isEqualTo(200);
            assertThat(settings.body().get("zone").asString()).isEqualTo("Asia/Ho_Chi_Minh");
        }
        assertThat(get("/settings", null).status()).isEqualTo(401);
    }
}
