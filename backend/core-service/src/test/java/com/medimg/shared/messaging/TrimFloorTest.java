package com.medimg.shared.messaging;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.Optional;

import org.junit.jupiter.api.Test;

import com.medimg.shared.messaging.TrimFloor.GroupState;

class TrimFloorTest {

    @Test
    void aGroupWithNothingPendingNeedsEverythingAfterItsLastDeliveredId() {
        assertThat(TrimFloor.of(List.of(new GroupState("100-5", null)))).contains("100-6");
    }

    @Test
    void aPendingEntryBelowTheLastDeliveredIdHoldsTheFloorDown() {
        assertThat(TrimFloor.of(List.of(new GroupState("100-5", "90-2")))).contains("90-2");
    }

    @Test
    void theLowerOfTwoGroupsDecides() {
        List<GroupState> groups = List.of(new GroupState("200-0", null), new GroupState("150-9", null));

        assertThat(TrimFloor.of(groups)).contains("150-10");
    }

    @Test
    void aGroupThatHasReadNothingKeepsEverything() {
        assertThat(TrimFloor.of(List.of(new GroupState("0-0", null), new GroupState("500-0", null)))).contains("0-1");
    }

    @Test
    void idsAreComparedAsNumbersNotAsText() {
        assertThat(TrimFloor.of(List.of(new GroupState("1000-0", null), new GroupState("999-0", "99-0"))))
                .contains("99-0");
        assertThat(TrimFloor.of(List.of(new GroupState("1000-0", null), new GroupState("999-9", null))))
                .contains("999-10");
    }

    @Test
    void aStreamWithoutGroupsHasNoFloor() {
        assertThat(TrimFloor.of(List.of())).isEqualTo(Optional.empty());
    }

    @Test
    void theSuccessorOfAnIdIsTheNextOneUp() {
        assertThat(TrimFloor.successor("1700000000000-3")).isEqualTo("1700000000000-4");
    }
}
