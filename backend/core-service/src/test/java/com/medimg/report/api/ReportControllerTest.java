package com.medimg.report.api;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.util.Collections;
import java.util.UUID;

import org.hamcrest.Matchers;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import com.medimg.report.application.KeyImageService;
import com.medimg.report.application.ReportService;
import com.medimg.shared.web.GlobalExceptionHandler;

class ReportControllerTest {

    private static final String REPORT = "0b7a1f52-8c3e-4d6a-b1a5-7e2d9c4f6a10";

    private ReportService reports;
    private MockMvc mvc;

    @BeforeEach
    void setUp() {
        reports = mock(ReportService.class);
        mvc = MockMvcBuilders.standaloneSetup(new ReportController(reports, mock(KeyImageService.class)))
                .setControllerAdvice(new GlobalExceptionHandler()).build();
    }

    private ResultActions update(String body) throws Exception {
        return mvc.perform(put("/api/v1/reports/" + REPORT).contentType(MediaType.APPLICATION_JSON).content(body));
    }

    @Test
    void tooManyKeyImagesAreRefusedWithOneError() throws Exception {
        String image = "{\"caption\":\"marker-6630\"}";

        update("{\"rowVersion\":1,\"keyImages\":[" + String.join(",", Collections.nCopies(8, image)) + "]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors.length()").value(1))
                .andExpect(jsonPath("$.errors[0].field").value("keyImages"))
                .andExpect(content().string(Matchers.not(Matchers.containsString("marker-6630"))));
        verifyNoInteractions(reports);
    }

    @Test
    void severalWrongFieldsAreAnsweredTogether() throws Exception {
        update("{\"keyImages\":[{\"caption\":\"c\"}]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors.length()").value(2));
    }

    @Test
    void aNullKeyImageIsRefused() throws Exception {
        update("{\"rowVersion\":1,\"keyImages\":[null]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors[0].field").value("keyImages[0]"));
        verifyNoInteractions(reports);
    }

    @Test
    void validRequestsReachTheService() throws Exception {
        update("{\"rowVersion\":1,\"impression\":\"ok\"}").andExpect(status().isOk());
        update("{\"rowVersion\":1,\"keyImages\":[{\"id\":\"" + UUID.randomUUID() + "\",\"caption\":\"c\"}]}")
                .andExpect(status().isOk());
        verify(reports, times(2)).update(any(UUID.class), any());
    }
}
