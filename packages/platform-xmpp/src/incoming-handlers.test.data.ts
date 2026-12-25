export interface StanzaMamQuery {
    id: string;
    target?: { id: string; type: string };
    archive?: string;
    queryId?: string;
}

export interface StanzaRoomQuery {
    id: string;
    kind: "attendance" | "room-info";
    room: string;
}

export interface StanzaSetup {
    /** In-flight MAM queries to register before feeding the stanza. */
    mam?: StanzaMamQuery[];
    /** Room JIDs to register in `__knownRooms`, so actor/typing matches. */
    knownRooms?: string[];
    /**
     * In-flight account-self queries (`displayed_query_`/`server_info_`) to
     * register before feeding the stanza. The expected sender defaults to the
     * session's own bare JID.
     */
    accountQueries?: string[];
    /** In-flight attendance / room-info queries to register before the reply. */
    roomQueries?: StanzaRoomQuery[];
}

export const stanzas: Array<
    [string, string, Record<string, unknown>, StanzaSetup?]
> = [
    [
        "presence error 1",
        `<presence type="error" to="hermes@5apps.com/hyperchannel" from="xmpp.5apps.com/#watercooler" xmlns:stream="http://etherx.jabber.org/streams"><error type="cancel"> <remote-server-not-found xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></presence>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "join",
            actor: { id: "xmpp.5apps.com/#watercooler", type: "room" },
            error: "remote server not found xmpp.5apps.com/#watercooler",
            target: { id: "hermes@5apps.com/hyperchannel", type: "person" },
        },
    ],
    [
        "presence error 2",
        `<presence type="error" to="hermes@5apps.com/hyperchannel" from="xmpp.5apps.com/#watercooler" xmlns:stream="http://etherx.jabber.org/streams"><error type="cancel"><not-allowed xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/><text xmlns="urn:ietf:params:xml:ns:xmpp-stanzas">Communication with remote domains is not enabled</text></error></presence>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "update",
            actor: { id: "xmpp.5apps.com/#watercooler", type: "room" },
            error:
                '<error type="cancel"><not-allowed xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/>' +
                '<text xmlns="urn:ietf:params:xml:ns:xmpp-stanzas">Communication with remote domains is not enabled</text>' +
                "</error>",
            target: { id: "hermes@5apps.com/hyperchannel", type: "person" },
        },
    ],
    [
        "initial presence",
        `<presence to="foo@bar.org" from="baz@bag.org"></presence>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "update",
            actor: { id: "baz@bag.org", type: "person" },
            target: { id: "foo@bar.org", type: "person" },
            object: { type: "presence", presence: "online" },
        },
    ],
    [
        "presence body",
        `<presence to="foo@bar.org" from="baz@bag.org"><show>online</show> <status>away message!</status></presence>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "update",
            actor: { id: "baz@bag.org", type: "person" },
            target: { id: "foo@bar.org", type: "person" },
            object: {
                type: "presence",
                content: "away message!",
                presence: "online",
            },
        },
    ],
    [
        "presence unavailable",
        `<presence to="foo@bar.org/hyperchannel" from="baz@bag.org/yarg" type="unavailable"><x xmlns="http://jabber.org/protocol/muc#user"><item affiliation="owner" role="none"></item></x></presence>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "update",
            actor: { type: "person", id: "baz@bag.org/yarg" },
            target: { id: "foo@bar.org/hyperchannel", type: "person" },
            object: { type: "presence", presence: "offline" },
        },
    ],
    [
        "presence away",
        `<presence to="foo@bar.org/hyperchannel" from="baz@bag.org/yarg" type="available"><show>away</show><x xmlns="http://jabber.org/protocol/muc#user"><item affiliation="owner" role="none"></item></x></presence>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "update",
            actor: { type: "person", id: "baz@bag.org/yarg" },
            target: { id: "foo@bar.org/hyperchannel", type: "person" },
            object: { type: "presence", presence: "away" },
        },
    ],
    [
        "attendance",
        `<iq id="muc_id" type="result" to="ernie@jabber.net/Home" from="PartyChatRoom@jabber.net" xmlns:stream="http://etherx.jabber.org/streams"> <query xmlns="http://jabber.org/protocol/disco#items"> <item jid="PartyChatRoom@jabber.net/ernie" name="ernie"/> <item jid="PartyChatRoom@jabber.net/bert" name="bert"/><item jid="PartyChatRoom@jabber.net/oscar" name="oscar"/> <item jid="PartyChatRoom@jabber.net/big_bird" name="big_bird"/> <item jid="PartyChatRoom@jabber.net/elmo" name="elmo"/></query></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { id: "PartyChatRoom@jabber.net", type: "room" },
            target: { id: "ernie@jabber.net/Home", type: "person" },
            object: {
                type: "attendance",
                members: ["ernie", "bert", "oscar", "big_bird", "elmo"],
            },
        },
        {
            roomQueries: [
                {
                    id: "attendance_00000000-0000-4000-8000-000000000000",
                    kind: "attendance",
                    room: "PartyChatRoom@jabber.net",
                },
            ],
        },
    ],
    [
        "message",
        `<message from="radical@example.org/thinkpad" to="user@example.org" type="chat" id="purple9840c15f" xmlns:stream="http://etherx.jabber.org/streams">
       <active xmlns="http://jabber.org/protocol/chatstates" />
       <stanza-id xmlns="urn:xmpp:sid:0" id="123456789" by="user@example.org" />
       <body>ohai</body>
     </message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "send",
            actor: { type: "person", id: "radical@example.org/thinkpad" },
            target: { type: "person", id: "user@example.org" },
            object: {
                type: "message",
                content: "ohai",
                id: "purple9840c15f",
                "xmpp:stanza-id": "123456789",
            },
        },
    ],
    [
        "message with delay (e.g. offline message)",
        `<message from="radical@example.org/thinkpad" to="user@example.org" type="chat" id="purple9840c15f" xmlns:stream="http://etherx.jabber.org/streams">
       <active xmlns="http://jabber.org/protocol/chatstates" />
       <stanza-id xmlns="urn:xmpp:sid:0" id="123456789" by="user@example.org" />
       <delay xmlns="urn:xmpp:delay" from="jabber.org" stamp="2021-04-17T18:50:25Z">Offline Storage</delay>
       <body>ohai</body>
     </message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "send",
            published: "2021-04-17T18:50:25.000Z",
            actor: { type: "person", id: "radical@example.org/thinkpad" },
            target: { type: "person", id: "user@example.org" },
            object: {
                type: "message",
                content: "ohai",
                id: "purple9840c15f",
                "xmpp:stanza-id": "123456789",
            },
        },
    ],
    [
        "message correction (XEP-0308)",
        `<message from="radical@example.org/thinkpad" to="user@example.org" type="chat" id="purple9840c15f" xmlns:stream="http://etherx.jabber.org/streams">
       <active xmlns="http://jabber.org/protocol/chatstates" />
       <stanza-id xmlns="urn:xmpp:sid:0" id="123456789" by="user@example.org" />
       <replace id="purple1234c15f" />
       <body>oh hey</body>
     </message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "send",
            actor: { type: "person", id: "radical@example.org/thinkpad" },
            target: { type: "person", id: "user@example.org" },
            object: {
                type: "message",
                content: "oh hey",
                id: "purple9840c15f",
                "xmpp:stanza-id": "123456789",
                "xmpp:replace": { id: "purple1234c15f" },
            },
        },
    ],
    [
        "group message",
        `<message from='coven@chat.shakespeare.lit/thirdwitch' id='hysf1v37' to='crone1@shakespeare.lit/desktop' type='groupchat'>
       <stanza-id id="123456789" by="coven@chat.shakespeare.lit" />
       <body>Thrice the brinded cat hath mew'd.</body>
     </message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "send",
            actor: {
                type: "person",
                id: "coven@chat.shakespeare.lit/thirdwitch",
                name: "thirdwitch",
            },
            target: { type: "room", id: "coven@chat.shakespeare.lit" },
            object: {
                id: "hysf1v37",
                type: "message",
                content: "Thrice the brinded cat hath mew'd.",
                "xmpp:stanza-id": "123456789",
            },
        },
    ],
    [
        "subscribe",
        `<presence from="contact@example.org/phone" to="user@example.org" type="subscribe"></presence>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "request-friend",
            actor: { id: "contact@example.org", type: "person" },
            target: { id: "user@example.org", type: "person" },
        },
    ],
    // [
    //   'status',
    //   `<presence><show>away</show><status>feeding the chickens</status></presence>`,
    //   {}
    // ],
    // [
    //   'request roster',
    //   `<iq from=’abc@example.com’ type=’get’ id=’xyz123’>
    //   <query xmlns=’jabber:iq:roster’/> </iq>`,
    //   {}
    // ],
    // [
    //   'present roster',
    //   `<iq to=’abc@example.com’ type=’result’ id=’xyz123’> <query xmlns=’jabber:iq:roster’>
    //    <item jid=’efg@example.com’ name=’EFG’/> <item jid=’hij’@ example.com’ name=’HIJ’/>
    //    </query> </iq>`,
    //   {}
    // ],
    // [
    //   'join room',
    //   `<presence from='hav66@shakespeare.lit/pda' id='n13mt3l'
    //   to='coven@chat.shakespeare.lit/thirdwitch'>
    //   <x xmlns='http://jabber.org/protocol/muc'/> </presence>`,
    //   {}
    // ],
    [
        "JID malformed",
        `<presence from='coven@chat.shakespeare.lit' id='273hs51g' to='hag66@shakespeare.lit/pda' type='error'> <error by='coven@chat.shakespeare.lit' type='modify'> <jid-malformed xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/> </error> </presence>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "update",
            actor: { id: "coven@chat.shakespeare.lit", type: "room" },
            error: `<error by="coven@chat.shakespeare.lit" type="modify"> <jid-malformed xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/> </error>`,
            target: { id: "hag66@shakespeare.lit/pda", type: "person" },
        },
    ],
    // [
    //   'presence affiliation owner',
    //   `<presence from='coven@chat.shakespeare.lit/firstwitch'
    //   id='3DCB0401-D7CF-4E31-BE05-EDF8D057BFBD' to='hag66@shakespeare.lit/pda'>
    //   <x xmlns='http://jabber.org/protocol/muc#user'> <item affiliation='owner'
    //   role='moderator'/> </x> </presence>`,
    //   {}
    // ],
    // [
    //   'presence affiliation member',
    //   `<presence from='coven@chat.shakespeare.lit/thirdwitch'
    //   id='27C55F89-1C6A-459A-9EB5-77690145D624' to='crone1@shakespeare.lit/desktop'>
    //   <x xmlns='http://jabber.org/protocol/muc#user'> <item affiliation='member'
    //   role='participant'/> </x> </presence>`,
    //   {}
    // ],
    // [
    //   'presence affiliation none',
    //   `<presence from='coven@chat.shakespeare.lit/thirdwitch'
    //   id='17232D15-134F-43C8-9A29-61C20A64B236' to='crone1@shakespeare.lit/desktop'>
    //   <x xmlns='http://jabber.org/protocol/muc#user'> <item affiliation='none'
    //   jid='hag66@shakespeare.lit/pda' role='participant'/> </x> </presence>`,
    //   {}
    // ]
    [
        "room info response",
        `<iq from='kosmos@kosmos.chat' to='jimmy@kosmos.org/pidgin' type='result' id='room_info_123456'>
          <query xmlns='http://jabber.org/protocol/disco#info'>
            <identity category='conference' name='Kosmos Development Room' type='text'/>
            <feature var='http://jabber.org/protocol/muc'/>
            <feature var='muc_passwordprotected'/>
            <feature var='muc_persistent'/>
          </query>
        </iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: {
                id: "kosmos@kosmos.chat",
                type: "room",
                name: "Kosmos Development Room",
            },
            target: {
                id: "jimmy@kosmos.org/pidgin",
                type: "person",
            },
            object: {
                type: "room-info",
                features: [
                    "http://jabber.org/protocol/muc",
                    "muc_passwordprotected",
                    "muc_persistent",
                ],
                identities: [
                    {
                        category: "conference",
                        type: "text",
                        name: "Kosmos Development Room",
                    },
                ],
            },
        },
        {
            roomQueries: [
                {
                    id: "room_info_123456",
                    kind: "room-info",
                    room: "kosmos@kosmos.chat",
                },
            ],
        },
    ],
    [
        "room info response without identity",
        `<iq from='anonymous@conference.jabber.org' to='jimmy@kosmos.org/pidgin' type='result' id='room_info_789'>
          <query xmlns='http://jabber.org/protocol/disco#info'>
            <feature var='http://jabber.org/protocol/muc'/>
          </query>
        </iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: {
                id: "anonymous@conference.jabber.org",
                type: "room",
                name: "anonymous@conference.jabber.org",
            },
            target: {
                id: "jimmy@kosmos.org/pidgin",
                type: "person",
            },
            object: {
                type: "room-info",
                features: ["http://jabber.org/protocol/muc"],
            },
        },
        {
            roomQueries: [
                {
                    id: "room_info_789",
                    kind: "room-info",
                    room: "anonymous@conference.jabber.org",
                },
            ],
        },
    ],
    [
        "room info response with empty features",
        `<iq from='empty@conference.jabber.org' to='jimmy@kosmos.org/pidgin' type='result' id='room_info_000'>
          <query xmlns='http://jabber.org/protocol/disco#info'>
            <identity category='conference' type='text'/>
          </query>
        </iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: {
                id: "empty@conference.jabber.org",
                type: "room",
                name: "empty@conference.jabber.org",
            },
            target: {
                id: "jimmy@kosmos.org/pidgin",
                type: "person",
            },
            object: {
                type: "room-info",
                features: [],
                identities: [
                    {
                        category: "conference",
                        type: "text",
                    },
                ],
            },
        },
        {
            roomQueries: [
                {
                    id: "room_info_000",
                    kind: "room-info",
                    room: "empty@conference.jabber.org",
                },
            ],
        },
    ],
    [
        "room info response with multiple identities",
        `<iq from='multilang@conference.jabber.org' to='jimmy@kosmos.org/pidgin' type='result' id='room_info_multi'>
          <query xmlns='http://jabber.org/protocol/disco#info'>
            <identity category='conference' type='text' name='Dev Room'/>
            <identity category='conference' type='text' name='Entwicklerraum'/>
            <feature var='http://jabber.org/protocol/muc'/>
          </query>
        </iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: {
                id: "multilang@conference.jabber.org",
                type: "room",
                name: "Dev Room",
            },
            target: {
                id: "jimmy@kosmos.org/pidgin",
                type: "person",
            },
            object: {
                type: "room-info",
                features: ["http://jabber.org/protocol/muc"],
                identities: [
                    {
                        category: "conference",
                        type: "text",
                        name: "Dev Room",
                    },
                    {
                        category: "conference",
                        type: "text",
                        name: "Entwicklerraum",
                    },
                ],
            },
        },
        {
            roomQueries: [
                {
                    id: "room_info_multi",
                    kind: "room-info",
                    room: "multilang@conference.jabber.org",
                },
            ],
        },
    ],
    [
        "room info response with extended data form",
        `<iq from='kosmos@kosmos.chat' to='jimmy@kosmos.org/pidgin' type='result' id='room_info_123456'>
          <query xmlns="http://jabber.org/protocol/disco#info">
            <identity name="Kosmos" type="text" category="conference" />
            <feature var="vcard-temp" />
            <feature var="http://jabber.org/protocol/muc" />
            <feature var="http://jabber.org/protocol/disco#info" />
            <feature var="http://jabber.org/protocol/disco#items" />
            <feature var="http://jabber.org/protocol/commands" />
            <feature var="urn:xmpp:message-moderate:0" />
            <feature var="urn:xmpp:message-moderate:1" />
            <feature var="urn:xmpp:message-retract:1" />
            <feature var="muc_public" />
            <feature var="muc_persistent" />
            <feature var="muc_open" />
            <feature var="muc_semianonymous" />
            <feature var="muc_moderated" />
            <feature var="muc_unsecured" />
            <feature var="jabber:iq:register" />
            <feature var="urn:xmpp:occupant-id:0" />
            <feature var="urn:xmpp:mam:tmp" />
            <feature var="urn:xmpp:mam:0" />
            <feature var="urn:xmpp:mam:1" />
            <feature var="urn:xmpp:mam:2" />
            <feature var="urn:xmpp:sid:0" />
            <x type="result" xmlns="jabber:x:data">
              <field var="FORM_TYPE" type="hidden">
                <value>http://jabber.org/protocol/muc#roominfo</value>
              </field>
              <field var="muc#roominfo_avatarhash" type="text-multi" label="Hash of the vCard-temp avatar of this room">
                <value>5ceb29f6a9b2c4a4e4bdbe42e4c0e8d9c1da4cf5</value>
              </field>
              <field var="muc#roominfo_occupants" type="text-single" label="Number of occupants">
                <value>13</value>
              </field>
              <field var="muc#roomconfig_roomname" type="text-single" label="Natural-Language Room Name">
                <value>Kosmos</value>
              </field>
              <field var="muc#roominfo_description" type="text-single" label="Room description" />
              <field var="muc#roomconfig_changesubject" type="boolean" label="Occupants May Change the Subject">
                <value>0</value>
              </field>
              <field var="muc#roomconfig_allowinvites" type="boolean" label="Occupants are allowed to invite others">
                <value>0</value>
              </field>
              <field var="muc#roomconfig_allow_query_users" type="boolean" label="Occupants are allowed to query others">
                <value>1</value>
              </field>
              <field var="muc#roomconfig_allowpm" type="list-single" label="Roles that May Send Private Messages">
                <value>anyone</value>
                <option label="Anyone">
                  <value>anyone</value>
                </option>
                <option label="Anyone with Voice">
                  <value>participants</value>
                </option>
                <option label="Moderators Only">
                  <value>moderators</value>
                </option>
                <option label="Nobody">
                  <value>none</value>
                </option>
              </field>
              <field var="muc#roominfo_lang" type="text-single" label="Natural Language for Room Discussions">
                <value>en</value>
              </field>
            </x>
          </query>
        </iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: {
                id: "kosmos@kosmos.chat",
                type: "room",
                name: "Kosmos",
            },
            target: {
                id: "jimmy@kosmos.org/pidgin",
                type: "person",
            },
            object: {
                type: "room-info",
                features: [
                    "vcard-temp",
                    "http://jabber.org/protocol/muc",
                    "http://jabber.org/protocol/disco#info",
                    "http://jabber.org/protocol/disco#items",
                    "http://jabber.org/protocol/commands",
                    "urn:xmpp:message-moderate:0",
                    "urn:xmpp:message-moderate:1",
                    "urn:xmpp:message-retract:1",
                    "muc_public",
                    "muc_persistent",
                    "muc_open",
                    "muc_semianonymous",
                    "muc_moderated",
                    "muc_unsecured",
                    "jabber:iq:register",
                    "urn:xmpp:occupant-id:0",
                    "urn:xmpp:mam:tmp",
                    "urn:xmpp:mam:0",
                    "urn:xmpp:mam:1",
                    "urn:xmpp:mam:2",
                    "urn:xmpp:sid:0",
                ],
                identities: [
                    {
                        category: "conference",
                        type: "text",
                        name: "Kosmos",
                    },
                ],
                roominfo: {
                    avatarhash: {
                        type: "text-multi",
                        label: "Hash of the vCard-temp avatar of this room",
                        value: ["5ceb29f6a9b2c4a4e4bdbe42e4c0e8d9c1da4cf5"],
                    },
                    occupants: {
                        type: "text-single",
                        label: "Number of occupants",
                        value: 13,
                    },
                    description: {
                        type: "text-single",
                        label: "Room description",
                        value: null,
                    },
                    lang: {
                        type: "text-single",
                        label: "Natural Language for Room Discussions",
                        value: "en",
                    },
                },
                roomconfig: {
                    roomname: {
                        type: "text-single",
                        label: "Natural-Language Room Name",
                        value: "Kosmos",
                    },
                    changesubject: {
                        type: "boolean",
                        label: "Occupants May Change the Subject",
                        value: false,
                    },
                    allowinvites: {
                        type: "boolean",
                        label: "Occupants are allowed to invite others",
                        value: false,
                    },
                    allow_query_users: {
                        type: "boolean",
                        label: "Occupants are allowed to query others",
                        value: true,
                    },
                    allowpm: {
                        type: "list-single",
                        label: "Roles that May Send Private Messages",
                        value: "anyone",
                        options: [
                            { label: "Anyone", value: "anyone" },
                            {
                                label: "Anyone with Voice",
                                value: "participants",
                            },
                            { label: "Moderators Only", value: "moderators" },
                            { label: "Nobody", value: "none" },
                        ],
                    },
                },
            },
        },
        {
            roomQueries: [
                {
                    id: "room_info_123456",
                    kind: "room-info",
                    room: "kosmos@kosmos.chat",
                },
            ],
        },
    ],
    [
        "mam archived room message",
        `<message to="user@example.org" from="room@conference.example.org" xmlns:stream="http://etherx.jabber.org/streams"><result xmlns="urn:xmpp:mam:2" queryid="mam_test1" id="arch-1"><forwarded xmlns="urn:xmpp:forward:0"><delay xmlns="urn:xmpp:delay" from="conference.example.org" stamp="2023-01-02T03:04:05Z"/><message xmlns="jabber:client" from="room@conference.example.org/alice" type="groupchat" id="msg-1"><body>hello world</body><stanza-id xmlns="urn:xmpp:sid:0" id="sid-1"/></message></forwarded></result></message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "send",
            published: "2023-01-02T03:04:05.000Z",
            actor: {
                type: "person",
                id: "room@conference.example.org/alice",
                name: "alice",
            },
            target: { type: "room", id: "room@conference.example.org" },
            object: {
                type: "message",
                content: "hello world",
                id: "msg-1",
                "xmpp:stanza-id": "arch-1",
                "xmpp:mam": {},
            },
        },
        {
            mam: [
                {
                    id: "mam_test1",
                    target: { id: "room@conference.example.org", type: "room" },
                    archive: "room@conference.example.org",
                },
            ],
        },
    ],
    [
        "mam archived 1:1 message",
        `<message to="user@example.org" from="user@example.org" xmlns:stream="http://etherx.jabber.org/streams"><result xmlns="urn:xmpp:mam:2" queryid="mam_test2" id="arch-2"><forwarded xmlns="urn:xmpp:forward:0"><delay xmlns="urn:xmpp:delay" stamp="2023-02-03T04:05:06Z"/><message xmlns="jabber:client" from="friend@example.org/phone" to="user@example.org" type="chat" id="msg-2"><body>hi there</body></message></forwarded></result></message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "send",
            published: "2023-02-03T04:05:06.000Z",
            actor: { type: "person", id: "friend@example.org/phone" },
            target: { type: "person", id: "friend@example.org" },
            object: {
                type: "message",
                content: "hi there",
                id: "msg-2",
                "xmpp:stanza-id": "arch-2",
                "xmpp:mam": {},
            },
        },
        {
            mam: [
                {
                    id: "mam_test2",
                    target: { id: "friend@example.org", type: "person" },
                    archive: "user@example.org",
                },
            ],
        },
    ],
    [
        "mam fin with paging data",
        `<iq from="room@conference.example.org" to="user@example.org" type="result" id="mam_test3"><fin xmlns="urn:xmpp:mam:2" complete="true"><set xmlns="http://jabber.org/protocol/rsm"><first>arch-10</first><last>arch-20</last><count>11</count></set></fin></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { type: "room", id: "room@conference.example.org" },
            target: { type: "person", id: "user@example.org" },
            object: {
                type: "mam",
                complete: true,
                stable: true,
                count: 11,
                first: "arch-10",
                last: "arch-20",
            },
        },
        {
            mam: [
                {
                    id: "mam_test3",
                    target: { id: "room@conference.example.org", type: "room" },
                    archive: "room@conference.example.org",
                },
            ],
        },
    ],
    [
        "mam fin with stable results",
        `<iq from="room@conference.example.org" to="user@example.org" type="result" id="mam_stable"><fin xmlns="urn:xmpp:mam:2" complete="true" stable="true"/></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { type: "room", id: "room@conference.example.org" },
            target: { type: "person", id: "user@example.org" },
            object: { type: "mam", complete: true, stable: true },
        },
        {
            mam: [
                {
                    id: "mam_stable",
                    target: { id: "room@conference.example.org", type: "room" },
                    archive: "room@conference.example.org",
                },
            ],
        },
    ],
    [
        "mam fin with stable=false",
        `<iq from="room@conference.example.org" to="user@example.org" type="result" id="mam_unstable"><fin xmlns="urn:xmpp:mam:2" complete="true" stable="false"/></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { type: "room", id: "room@conference.example.org" },
            target: { type: "person", id: "user@example.org" },
            object: { type: "mam", complete: true, stable: false },
        },
        {
            mam: [
                {
                    id: "mam_unstable",
                    target: { id: "room@conference.example.org", type: "room" },
                    archive: "room@conference.example.org",
                },
            ],
        },
    ],
    [
        "mam fin without complete attribute",
        `<iq from="room@conference.example.org" to="user@example.org" type="result" id="mam_test4"><fin xmlns="urn:xmpp:mam:2"><set xmlns="http://jabber.org/protocol/rsm"><first>arch-1</first><last>arch-5</last><count>5</count></set></fin></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { type: "room", id: "room@conference.example.org" },
            target: { type: "person", id: "user@example.org" },
            object: {
                type: "mam",
                complete: false,
                stable: true,
                count: 5,
                first: "arch-1",
                last: "arch-5",
            },
        },
        {
            mam: [
                {
                    id: "mam_test4",
                    target: { id: "room@conference.example.org", type: "room" },
                    archive: "room@conference.example.org",
                },
            ],
        },
    ],
    [
        "mam fin for an empty result set",
        `<iq from="room@conference.example.org" to="user@example.org" type="result" id="mam_test5"><fin xmlns="urn:xmpp:mam:2" complete="true"/></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { type: "room", id: "room@conference.example.org" },
            target: { type: "person", id: "user@example.org" },
            object: { type: "mam", complete: true, stable: true },
        },
        {
            mam: [
                {
                    id: "mam_test5",
                    target: { id: "room@conference.example.org", type: "room" },
                    archive: "room@conference.example.org",
                },
            ],
        },
    ],
    [
        "mam query error",
        `<iq from="room@conference.example.org" to="user@example.org" type="error" id="mam_test6"><error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { type: "room", id: "room@conference.example.org" },
            target: { type: "person", id: "user@example.org" },
            object: { type: "mam" },
            error: '<error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error>',
        },
        {
            mam: [
                {
                    id: "mam_test6",
                    target: { id: "room@conference.example.org", type: "room" },
                    archive: "room@conference.example.org",
                },
            ],
        },
    ],
    [
        "mam archived 1:1 message without a from attribute",
        `<message to="user@example.org" xmlns:stream="http://etherx.jabber.org/streams"><result xmlns="urn:xmpp:mam:2" queryid="mam_test7" id="arch-7"><forwarded xmlns="urn:xmpp:forward:0"><delay xmlns="urn:xmpp:delay" stamp="2023-03-04T05:06:07Z"/><message xmlns="jabber:client" from="friend@example.org/tablet" to="user@example.org" type="chat" id="msg-7"><body>no from</body></message></forwarded></result></message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "send",
            published: "2023-03-04T05:06:07.000Z",
            actor: { type: "person", id: "friend@example.org/tablet" },
            target: { type: "person", id: "friend@example.org" },
            object: {
                type: "message",
                content: "no from",
                id: "msg-7",
                "xmpp:stanza-id": "arch-7",
                "xmpp:mam": {},
            },
        },
        {
            mam: [
                {
                    id: "mam_test7",
                    target: { id: "friend@example.org", type: "person" },
                    archive: "user@example.org",
                },
            ],
        },
    ],
    [
        "mam fin without a from attribute",
        `<iq to="user@example.org" type="result" id="mam_test8"><fin xmlns="urn:xmpp:mam:2" complete="true"><set xmlns="http://jabber.org/protocol/rsm"><first>arch-1</first><last>arch-2</last><count>2</count></set></fin></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { type: "person", id: "friend@example.org" },
            target: { type: "person", id: "user@example.org" },
            object: {
                type: "mam",
                complete: true,
                stable: true,
                count: 2,
                first: "arch-1",
                last: "arch-2",
            },
        },
        {
            mam: [
                {
                    id: "mam_test8",
                    target: { id: "friend@example.org", type: "person" },
                    archive: "user@example.org",
                },
            ],
        },
    ],
    [
        "mam fin echoes a client correlation queryId",
        `<iq to="user@example.org" type="result" id="mam_corr1"><fin xmlns="urn:xmpp:mam:2" complete="true"><set xmlns="http://jabber.org/protocol/rsm"><first>arch-1</first><last>arch-2</last><count>2</count></set></fin></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { type: "person", id: "friend@example.org" },
            target: { type: "person", id: "user@example.org" },
            object: {
                type: "mam",
                complete: true,
                stable: true,
                count: 2,
                first: "arch-1",
                last: "arch-2",
                queryId: "tok-123",
            },
        },
        {
            mam: [
                {
                    id: "mam_corr1",
                    target: { id: "friend@example.org", type: "person" },
                    archive: "user@example.org",
                    queryId: "tok-123",
                },
            ],
        },
    ],
    [
        "mam error echoes a client correlation queryId",
        `<iq from="room@conference.example.org" to="user@example.org" type="error" id="mam_corr2"><error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { type: "room", id: "room@conference.example.org" },
            target: { type: "person", id: "user@example.org" },
            object: { type: "mam", queryId: "tok-456" },
            error: '<error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error>',
        },
        {
            mam: [
                {
                    id: "mam_corr2",
                    target: { id: "room@conference.example.org", type: "room" },
                    archive: "room@conference.example.org",
                    queryId: "tok-456",
                },
            ],
        },
    ],
    [
        "displayed catch-up result (XEP-0490)",
        `<iq to="user@example.org" type="result" id="displayed_query_00000000-0000-4000-8000-000000000000"><pubsub xmlns="http://jabber.org/protocol/pubsub"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" id="mds-1" by="user@example.org"/></displayed></item><item id="room@conference.example.org"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" id="mds-2" by="room@conference.example.org"/></displayed></item></items></pubsub></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { id: "user@example.org", type: "person" },
            target: { id: "user@example.org", type: "person" },
            object: {
                type: "displayed",
                entries: [
                    {
                        chat: "romeo@montegue.lit",
                        stanzaId: "mds-1",
                        by: "user@example.org",
                    },
                    {
                        chat: "room@conference.example.org",
                        stanzaId: "mds-2",
                        by: "room@conference.example.org",
                    },
                ],
            },
        },
        {
            accountQueries: [
                "displayed_query_00000000-0000-4000-8000-000000000000",
            ],
        },
    ],
    [
        "displayed notification (XEP-0490 PEP event)",
        `<message from="user@example.org" to="user@example.org/balcony" type="headline" id="n1"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="mds-3"/></displayed></item></items></event></message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "update",
            actor: { id: "user@example.org", type: "person" },
            target: { id: "romeo@montegue.lit", type: "person" },
            object: {
                type: "displayed",
                stanzaId: "mds-3",
                by: "user@example.org",
            },
        },
    ],
    [
        "displayed notification for a known room",
        `<message from="user@example.org" to="user@example.org/balcony" type="headline" id="n2"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="room@conference.example.org"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="room@conference.example.org" id="mds-4"/></displayed></item></items></event></message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "update",
            actor: { id: "user@example.org", type: "person" },
            target: { id: "room@conference.example.org", type: "room" },
            object: {
                type: "displayed",
                stanzaId: "mds-4",
                by: "room@conference.example.org",
            },
        },
        { knownRooms: ["room@conference.example.org"] },
    ],
    [
        "server-info result",
        `<iq to="user@example.org/res" type="result" id="server_info_00000000-0000-4000-8000-000000000000"><query xmlns="http://jabber.org/protocol/disco#info"><identity category="server" type="im"/><feature var="http://jabber.org/protocol/pubsub#publish-options"/><feature var="urn:xmpp:mds:server-assist:0"/></query></iq>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "query",
            actor: { id: "user@example.org", type: "person" },
            target: { id: "user@example.org", type: "person" },
            object: {
                type: "server-info",
                "xmpp:displayed": { publishOptions: true },
            },
        },
        {
            accountQueries: [
                "server_info_00000000-0000-4000-8000-000000000000",
            ],
        },
    ],
    [
        "carbon received message (XEP-0280)",
        `<message from="user@example.org" to="user@example.org/desktop" type="chat"><received xmlns="urn:xmpp:carbons:2"><forwarded xmlns="urn:xmpp:forward:0"><message xmlns="jabber:client" from="friend@example.org/phone" to="user@example.org/mobile" type="chat" id="c-recv-1"><body>hello via carbon</body><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="sid-carbon-1"/></message></forwarded></received></message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "send",
            actor: { type: "person", id: "friend@example.org/phone" },
            target: { type: "person", id: "user@example.org/mobile" },
            object: {
                type: "message",
                id: "c-recv-1",
                content: "hello via carbon",
                "xmpp:stanza-id": "sid-carbon-1",
                "xmpp:carbon": "received",
            },
        },
    ],
    [
        "carbon sent message (XEP-0280)",
        `<message from="user@example.org" to="user@example.org/desktop" type="chat"><sent xmlns="urn:xmpp:carbons:2"><forwarded xmlns="urn:xmpp:forward:0"><message xmlns="jabber:client" from="user@example.org/mobile" to="friend@example.org" type="chat" id="c-sent-1"><body>sent from phone</body><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="sid-carbon-2"/></message></forwarded></sent></message>`,
        {
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
            ],
            type: "send",
            actor: { type: "person", id: "user@example.org/mobile" },
            target: { type: "person", id: "friend@example.org" },
            object: {
                type: "message",
                id: "c-sent-1",
                content: "sent from phone",
                "xmpp:stanza-id": "sid-carbon-2",
                "xmpp:carbon": "sent",
            },
        },
    ],
];
