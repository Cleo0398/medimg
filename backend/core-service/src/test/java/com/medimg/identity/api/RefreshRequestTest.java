package com.medimg.identity.api;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.medimg.identity.api.AuthController.RefreshRequest;

class RefreshRequestTest {

    @Test
    void theTextOfARequestHoldsNoneOfItsValues() {
        String token = "token-" + UUID.randomUUID();
        String hash = "hash-" + UUID.randomUUID();
        String secret = "secret-" + UUID.randomUUID();

        String text = new RefreshRequest(token, hash, secret).toString();

        assertThat(text).doesNotContain(token, hash, secret);
    }
}
