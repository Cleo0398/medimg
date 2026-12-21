package com.medimg.identity.api;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;

import java.util.List;

import org.junit.jupiter.api.Test;

import com.medimg.identity.api.AuthController.RefreshRequest;
import com.medimg.identity.application.AuthService;

class AuthControllerTest {

    private final AuthService auth = mock(AuthService.class);
    private final AuthController controller = new AuthController(auth);

    @Test
    void theListIsPassedAsItIs() {
        controller.refresh(new RefreshRequest("t", "h", List.of("a", "b")));

        verify(auth).refresh("t", "h", List.of("a", "b"));
    }

    @Test
    void noSecretIsPassedAsAnEmptyList() {
        controller.refresh(new RefreshRequest("t", null, null));

        verify(auth).refresh("t", null, List.of());
    }
}
