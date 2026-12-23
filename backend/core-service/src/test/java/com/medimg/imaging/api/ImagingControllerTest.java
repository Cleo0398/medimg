package com.medimg.imaging.api;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.util.Collections;
import java.util.UUID;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.hamcrest.Matchers;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import com.medimg.imaging.application.StudyService;
import com.medimg.imaging.application.UploadService;
import com.medimg.shared.web.GlobalExceptionHandler;

class ImagingControllerTest {

    private static final String PATIENT = "6f1d6b0e-3a58-4c41-9d0b-2f5f0d3b9a11";
    private static final String UPLOAD = "0b7a1f52-8c3e-4d6a-b1a5-7e2d9c4f6a10";
    private static final String FILE = "{\"name\":\"scan.dcm\",\"size\":1024,\"contentType\":\"application/dicom\"}";

    private UploadService uploads;
    private MockMvc mvc;

    @BeforeEach
    void setUp() {
        uploads = mock(UploadService.class);
        mvc = MockMvcBuilders.standaloneSetup(new ImagingController(uploads, mock(StudyService.class)))
                .setControllerAdvice(new GlobalExceptionHandler()).build();
    }

    private ResultActions init(String body) throws Exception {
        return mvc.perform(post("/api/v1/uploads/init").contentType(MediaType.APPLICATION_JSON).content(body));
    }

    private ResultActions complete(String body) throws Exception {
        var request = post("/api/v1/uploads/" + UPLOAD + "/complete");
        return mvc.perform(body == null ? request : request.contentType(MediaType.APPLICATION_JSON).content(body));
    }

    private static String repeat(String element, int count) {
        return String.join(",", Collections.nCopies(count, element));
    }

    @Test
    void tooManyFilesAreRefusedWithOneError() throws Exception {
        String marker = "{\"name\":\"marker-4417\",\"size\":-1,\"contentType\":\"\"}";

        init("{\"patientId\":\"" + PATIENT + "\",\"files\":[" + repeat(marker, 3) + "]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors.length()").value(1))
                .andExpect(jsonPath("$.errors[0].field").value("files"))
                .andExpect(content().string(Matchers.not(Matchers.containsString("marker-4417"))));
        verifyNoInteractions(uploads);
    }

    @Test
    void tooManySpacingsAreRefusedWithOneError() throws Exception {
        init("{\"patientId\":\"" + PATIENT + "\",\"files\":[" + FILE + "],\"sliceSpacingMm\":[0,0,0,0,99999.5]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors.length()").value(1))
                .andExpect(jsonPath("$.errors[0].field").value("sliceSpacingMm"))
                .andExpect(content().string(Matchers.not(Matchers.containsString("99999.5"))));
        verifyNoInteractions(uploads);
    }

    @Test
    void tooManyCompletedFilesAreRefusedWithOneError() throws Exception {
        String file = "{\"fileId\":\"" + UPLOAD + "\",\"parts\":[{\"partNumber\":0,\"etag\":\"marker-5521\"}]}";

        complete("{\"files\":[" + repeat(file, 3) + "]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors.length()").value(1))
                .andExpect(jsonPath("$.errors[0].field").value("files"))
                .andExpect(content().string(Matchers.not(Matchers.containsString("marker-5521"))));
        verifyNoInteractions(uploads);
    }

    @Test
    void tooManyPartsAreRefusedWithOneError() throws Exception {
        String part = "{\"partNumber\":0,\"etag\":\"marker-7718\"}";

        complete("{\"files\":[{\"fileId\":\"" + UPLOAD + "\",\"parts\":[" + repeat(part, 10_001) + "]}]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors.length()").value(1))
                .andExpect(jsonPath("$.errors[0].field").value("files[0].parts"))
                .andExpect(content().string(Matchers.not(Matchers.containsString("marker-7718"))));
        verifyNoInteractions(uploads);
    }

    @Test
    void severalWrongFieldsAreAnsweredTogether() throws Exception {
        init("{\"files\":[{\"name\":\"\",\"size\":1024,\"contentType\":\"application/dicom\"}]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors.length()").value(2));
    }

    @Test
    void aNullFileIsRefused() throws Exception {
        init("{\"patientId\":\"" + PATIENT + "\",\"files\":[null]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors[0].field").value("files[0]"));
        verifyNoInteractions(uploads);
    }

    @Test
    void aNullCompletedFileIsRefused() throws Exception {
        complete("{\"files\":[null]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors[0].field").value("files[0]"));
        verifyNoInteractions(uploads);
    }

    @Test
    void nullPartsAreRefusedWithOneError() throws Exception {
        complete("{\"files\":[{\"fileId\":\"" + UPLOAD + "\",\"parts\":[null,null,null]}]}")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors.length()").value(1))
                .andExpect(jsonPath("$.errors[0].field").value("files[0].parts"));
        verifyNoInteractions(uploads);
    }

    @Test
    void validRequestsReachTheService() throws Exception {
        init("{\"patientId\":\"" + PATIENT + "\",\"files\":[" + FILE + "],\"sliceSpacingMm\":[0.7,0.7,2.5]}")
                .andExpect(status().isCreated());
        verify(uploads).init(any());

        complete("{\"files\":[{\"fileId\":\"" + UPLOAD + "\",\"parts\":[{\"partNumber\":1,\"etag\":\"e1\"}]}]}")
                .andExpect(status().isAccepted());
        complete(null).andExpect(status().isAccepted());
        verify(uploads, times(2)).complete(any(UUID.class), any());
    }
}
