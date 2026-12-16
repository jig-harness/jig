module delegatedMerge {
  type Incident = {
    phase: str,
    event: str,
    pending: bool,
    paused: bool,
    hold: bool,
    uncertain: bool,
    otherSent: bool,
    sentWithHold: bool,
  }

  var incident: Incident

  action init = incident' = {
    phase: "initial",
    event: "start",
    pending: false,
    paused: false,
    hold: false,
    uncertain: false,
    otherSent: false,
    sentWithHold: false,
  }

  // The candidate passed the final read. The forge may change after this.
  action finalRead = all {
    incident.phase == "initial",
    incident' = { ...incident, phase: "admitted", event: "finalRead" },
  }

  action addHold = all {
    incident.phase == "admitted",
    not(incident.hold),
    incident' = { ...incident, hold: true, event: "holdArrived" },
  }

  // GitHub receives the request. With the act lock held, arming the journal
  // immediately before this boundary is equivalent to arming in this action.
  action send(recordIntent: bool): bool = all {
    incident.phase == "admitted",
    incident' = {
      ...incident,
      phase: "inFlight",
      event: "send",
      pending: recordIntent,
      sentWithHold: incident.hold,
    },
  }

  action verified = all {
    incident.phase == "inFlight",
    incident' = { ...incident, phase: "recovered", event: "verified", pending: false },
  }

  action crash = all {
    incident.phase == "inFlight",
    incident' = { ...incident, phase: "crashed", event: "crash", uncertain: true },
  }

  action loseReply = all {
    incident.phase == "inFlight",
    incident' = { ...incident, phase: "lostReply", event: "lostReply", uncertain: true },
  }

  // A crash leaves the work for the next tick. A lost reply can also trigger
  // the pause write on the same tick before the next tick tries another merge.
  action recover(writeSucceeded: bool, keepPending: bool): bool = all {
    Set("crashed", "lostReply").contains(incident.phase),
    writeSucceeded.implies(incident.pending),
    incident' = {
      ...incident,
      phase: "recovered",
      event: if (not(incident.pending)) "noIntent"
             else if (writeSucceeded) "pauseWritten" else "pauseWriteFailed",
      pending: incident.pending and (writeSucceeded or keepPending),
      paused: writeSucceeded,
    },
  }

  // The next candidate is eligible and belongs to a different repository on
  // the same host. Collapse its admission and send to the host interlock check.
  action nextRepository = all {
    incident.phase == "recovered",
    val allowed = not(incident.pending or incident.paused)
    incident' = {
      ...incident,
      phase: "done",
      event: if (allowed) "otherSent" else "otherBlocked",
      otherSent: allowed,
    },
  }

  action done = all {
    incident.phase == "done",
    incident' = incident,
  }

  action step = any {
    finalRead,
    addHold,
    send(true),
    verified,
    crash,
    loseReply,
    recover(true, true),
    recover(false, true),
    nextRepository,
    done,
  }

  // Negative controls each isolate one omitted safeguard.
  action sendBeforeIntent = any {
    finalRead,
    send(false),
    crash,
    recover(false, true),
    nextRepository,
    done,
  }

  action loseInterlockOnWriteFailure = any {
    finalRead,
    send(true),
    loseReply,
    recover(false, false),
    nextRepository,
    done,
  }

  val blocksUnverifiedMerge = not(incident.uncertain and incident.otherSent)
  val noSendAfterHold = not(incident.sentWithHold)
}
