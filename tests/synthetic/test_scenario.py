"""Edge cases of autoclipper.synthetic.scenario."""

from autoclipper.synthetic.scenario import PILOT_VOD_PLANS, VOD_PLANS, build_scenario


def test_pilot_scenario_adds_three_vods_from_five_streamers() -> None:
    scenario = build_scenario(0, pilot=True)

    assert [vod.plan.video_id for vod in scenario.vods] == [
        "9100000001",
        "9100000002",
        "9100000003",
        "9100000004",
        "9100000005",
        "9100000006",
    ]
    assert len(scenario.broadcasters) == 5
    assert {broadcaster["login"] for broadcaster in scenario.broadcasters} == {
        f"user_{index:03d}" for index in range(1, 6)
    }
    assert set(scenario.chat) == {vod.plan.video_id for vod in scenario.vods}
    assert [vod.plan for vod in scenario.vods] == [*VOD_PLANS, *PILOT_VOD_PLANS]
    assert {row["broadcaster_id"] for row in scenario.vod_rows} == {
        broadcaster["broadcaster_id"] for broadcaster in scenario.broadcasters
    }


def test_standard_scenario_keeps_three_vods_and_two_broadcasters() -> None:
    scenario = build_scenario(0)

    assert [vod.plan.video_id for vod in scenario.vods] == [
        "9100000001",
        "9100000002",
        "9100000003",
    ]
    assert len(scenario.broadcasters) == 2
    assert set(scenario.chat) == {vod.plan.video_id for vod in scenario.vods}
