package com.medimg.identity.api;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;

import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;

import com.medimg.identity.api.AuthController.RefreshRequest;
import com.medimg.identity.application.AuthService;
import com.medimg.shared.web.ApiException;

class AuthControllerTest {

    private final AuthService auth = mock(AuthService.class);
    private final AuthController controller = new AuthController(auth);

    @Test
    void bothSecretFieldsAtOnceAreABadRequestThatEchoesNothing() {
        String single = "single-" + "s".repeat(40);
        String listed = "listed-" + "l".repeat(40);

        assertThatThrownBy(() -> controller.refresh(new RefreshRequest("t", null, single, List.of(listed))))
                .isInstanceOfSatisfying(ApiException.class, e -> {
                    assertThat(e.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
                    assertThat(e.getBody().getDetail()).doesNotContain(single, listed);
                });
        verifyNoInteractions(auth);
    }

    @Test
    void theSingleSecretIsPassedAsAListOfOne() {
        controller.refresh(new RefreshRequest("t", "h", "single", null));

        verify(auth).refresh("t", "h", List.of("single"));
    }

    @Test
    void theListIsPassedAsItIs() {
        controller.refresh(new RefreshRequest("t", "h", null, List.of("a", "b")));

        verify(auth).refresh("t", "h", List.of("a", "b"));
    }

    @Test
    void noSecretIsPassedAsAnEmptyList() {
        controller.refresh(new RefreshRequest("t", null, null, null));

        verify(auth).refresh("t", null, List.of());
    }
}
