import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { logger } from '../../utils/logger.js';
import { publishWsEvent } from '../../websocket/redisPubSub.js';

export class AgencyChatService {
  /**
   * List all conversations for the user (as Host or Customer).
   * Automatically deduplicates and consolidates multiple threads from the same customer into 1 clean unified thread.
   */
  static async listAgencyConversations(userId: string, requestedHostId?: string) {
    const hostProfile = await prisma.hostProfile.findFirst({
      where: {
        OR: [
          { user_id: userId },
          { host_id: userId },
        ],
      },
    });

    const isHost = Boolean(
      hostProfile &&
      (!requestedHostId ||
        requestedHostId === hostProfile.host_id ||
        requestedHostId === hostProfile.user_id ||
        requestedHostId === userId)
    );

    const whereClause: any = isHost
      ? { host_profile_id: hostProfile!.host_id }
      : { customer_id: userId };

    if (requestedHostId && !isHost) {
      const targetHost = await prisma.hostProfile.findFirst({
        where: {
          OR: [
            { host_id: requestedHostId },
            { user_id: requestedHostId },
          ],
        },
      });
      if (targetHost) {
        whereClause.host_profile_id = targetHost.host_id;
      }
    }

    const conversations = await prisma.agencyConversation.findMany({
      where: whereClause,
      orderBy: { last_message_at: 'desc' },
      include: {
        customer: {
          select: {
            user_id: true,
            name: true,
            email: true,
            picture: true,
            phone: true,
          },
        },
        host_profile: {
          select: {
            host_id: true,
            display_name: true,
            logo_url: true,
            contact_phone: true,
            contact_email: true,
            tours: {
              where: { status: 'PUBLISHED' },
              select: {
                tour_id: true,
                title: true,
                destination_city: true,
                base_price: true,
                cover_image_url: true,
              },
              take: 5,
            },
          },
        },
        trip: {
          select: {
            trip_id: true,
            name: true,
            destination: true,
            price_per_person: true,
            travel_date: true,
            cover_url: true,
          },
        },
        tour: {
          select: {
            tour_id: true,
            title: true,
            destination_city: true,
            base_price: true,
            cover_image_url: true,
          },
        },
        messages: {
          orderBy: { created_at: 'asc' },
          select: {
            message_id: true,
            sender_id: true,
            sender_role: true,
            message: true,
            created_at: true,
            read_at: true,
          },
        },
      },
    });

    // -------------------------------------------------------------------------
    // Automatic Deduplication & Consolidation (Merge duplicate customer threads)
    // -------------------------------------------------------------------------
    const customerThreadMap = new Map<string, any[]>();

    for (const conv of conversations) {
      const groupKey = `${conv.customer_id}_${conv.host_profile_id}`;
      if (!customerThreadMap.has(groupKey)) {
        customerThreadMap.set(groupKey, []);
      }
      customerThreadMap.get(groupKey)!.push(conv);
    }

    const consolidatedConversations: any[] = [];

    for (const [_, threadGroup] of customerThreadMap.entries()) {
      if (threadGroup.length === 1) {
        consolidatedConversations.push(threadGroup[0]);
        continue;
      }

      // If multiple threads exist for the same customer:
      // Sort to find the primary conversation (one with most messages or newest message)
      threadGroup.sort((a, b) => {
        const msgDiff = (b.messages?.length || 0) - (a.messages?.length || 0);
        if (msgDiff !== 0) return msgDiff;
        return new Date(b.last_message_at).getTime() - new Date(a.last_message_at).getTime();
      });

      const primary = threadGroup[0];
      const duplicates = threadGroup.slice(1);
      const duplicateIds = duplicates.map((d) => d.conversation_id);

      // Async merge in background: move messages from duplicates to primary, then delete duplicates
      (async () => {
        try {
          if (duplicateIds.length > 0) {
            await prisma.agencyConversationMessage.updateMany({
              where: { conversation_id: { in: duplicateIds } },
              data: { conversation_id: primary.conversation_id },
            });

            await prisma.agencyConversation.deleteMany({
              where: { conversation_id: { in: duplicateIds } },
            });
            logger.info(
              { customer_id: primary.customer_id, primaryId: primary.conversation_id, mergedCount: duplicates.length },
              '[AGENCY_CHAT] Successfully consolidated duplicate customer conversation threads into one unified thread'
            );
          }
        } catch (err) {
          logger.warn({ err }, '[AGENCY_CHAT] Non-fatal background thread consolidation notice');
        }
      })();

      // In-memory combined messages
      const allMessages = threadGroup
        .flatMap((t) => t.messages || [])
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

      // Deduplicate messages by message_id
      const uniqueMsgMap = new Map<string, any>();
      for (const m of allMessages) {
        uniqueMsgMap.set(m.message_id, m);
      }

      const combinedMessages = Array.from(uniqueMsgMap.values());
      const lastMsg = combinedMessages[combinedMessages.length - 1];

      consolidatedConversations.push({
        ...primary,
        last_message_text: lastMsg?.message || primary.last_message_text || '',
        last_message_at: lastMsg?.created_at || primary.last_message_at,
        messages: combinedMessages,
      });
    }

    // Sort by last message date descending
    consolidatedConversations.sort(
      (a, b) => new Date(b.last_message_at).getTime() - new Date(a.last_message_at).getTime()
    );

    return consolidatedConversations.map((conv) => {
      const matchedTour =
        conv.tour ||
        (conv.tour_id
          ? conv.host_profile?.tours?.find((t: any) => t.tour_id === conv.tour_id)
          : null) ||
        (conv.trip_id
          ? conv.host_profile?.tours?.find((t: any) => t.tour_id === conv.trip_id)
          : null);
      const resolvedTripName =
        matchedTour?.title ||
        conv.trip?.name ||
        conv.trip_name ||
        'Direct Inquiry';
      const resolvedPrice =
        matchedTour?.base_price ??
        conv.trip?.price_per_person ??
        undefined;
      const resolvedDestination =
        matchedTour?.destination_city ||
        conv.trip?.destination ||
        undefined;
      const resolvedCover =
        matchedTour?.cover_image_url ||
        conv.trip?.cover_url ||
        undefined;

      return {
        id: conv.conversation_id,
        conversation_id: conv.conversation_id,
        customerId: conv.customer_id,
        customerUserId: conv.customer_id,
        customerName: conv.customer?.name || 'Traveler',
        customerEmail: conv.customer?.email || '',
        customerPhone: conv.customer?.phone || '',
        customerPicture: conv.customer?.picture || '',
        hostProfileId: conv.host_profile_id,
        host_profile_id: conv.host_profile_id,
        agencyName: conv.host_profile?.display_name || 'Verified Travel Agency',
        agencyLogo: conv.host_profile?.logo_url || '',
        tripId: conv.tour_id || conv.trip_id,
        tourId: conv.tour_id,
        tripName: resolvedTripName,
        tripPrice: resolvedPrice,
        tripDestination: resolvedDestination,
        tripCover: resolvedCover,
        status: conv.status,
        lastMessageText: conv.last_message_text || (conv.messages[conv.messages.length - 1]?.message ?? ''),
        last_message_text: conv.last_message_text || (conv.messages[conv.messages.length - 1]?.message ?? ''),
        lastMessageAt: conv.last_message_at,
        last_message_at: conv.last_message_at,
        updatedAt: new Date(conv.updated_at || conv.last_message_at).getTime(),
        messages: conv.messages.map((m: any) => ({
          id: m.message_id,
          messageId: m.message_id,
          message_id: m.message_id,
          conversationId: conv.conversation_id,
          conversation_id: conv.conversation_id,
          sender: m.sender_role.toLowerCase() === 'agency' ? 'agency' : 'customer',
          senderRole: m.sender_role,
          sender_role: m.sender_role,
          senderId: m.sender_id,
          sender_id: m.sender_id,
          text: m.message,
          message: m.message,
          timestamp: new Date(m.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
          time: new Date(m.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
          createdAt: m.created_at,
          created_at: m.created_at,
          read_at: m.read_at,
          edited: Boolean(m.edited_at),
          edited_at: m.edited_at,
          reply_to_id: m.reply_to_id,
          reply_to_text: m.reply_to_text,
          reply_to_sender_role: m.reply_to_sender_role,
        })),
      };
    });
  }

  /**
   * Get or create canonical conversation (Customer + Agency)
   * Ensures ONE continuous conversation thread per customer per agency.
   */
  static async getOrCreateConversation(
    userId: string,
    data: {
      host_profile_id?: string;
      agency_id?: string;
      host_id?: string;
      trip_id?: string;
      tour_id?: string;
      trip_name?: string;
      initial_message?: string;
    }
  ) {
    const hostId = data.host_profile_id || data.agency_id || (data as any).host_id || (data as any).hostId;

    let host = null;
    if (hostId) {
      host = await prisma.hostProfile.findFirst({
        where: {
          OR: [
            { host_id: hostId },
            { user_id: hostId },
          ],
        },
      });
    }

    let validTripId: string | null = null;
    let validTourId: string | null = (data as any).tour_id || null;
    let tourInfo: { title?: string; price?: number } | null = null;
    let tripName: string | null = (data as any).trip_name || null;

    const candidateId = data.trip_id || (data as any).tour_id;

    if (candidateId) {
      try {
        const existingTrip = await prisma.trip.findUnique({
          where: { trip_id: candidateId },
          select: { trip_id: true, host_profile_id: true, leader_id: true, name: true, price_per_person: true },
        });
        if (existingTrip) {
          validTripId = existingTrip.trip_id;
          tripName = tripName || existingTrip.name;
          if (!host && existingTrip.host_profile_id) {
            host = await prisma.hostProfile.findUnique({ where: { host_id: existingTrip.host_profile_id } });
          }
          if (!host && existingTrip.leader_id) {
            host = await prisma.hostProfile.findUnique({ where: { user_id: existingTrip.leader_id } });
          }
        } else {
          const tour = await prisma.tour.findUnique({
            where: { tour_id: candidateId },
            select: { tour_id: true, host_id: true, title: true, base_price: true },
          });
          if (tour) {
            validTourId = tour.tour_id;
            tourInfo = { title: tour.title, price: tour.base_price };
            tripName = tripName || tour.title;
            if (!host && tour.host_id) {
              host = await prisma.hostProfile.findUnique({ where: { host_id: tour.host_id } });
            }
          }
        }
      } catch {
        // Fallback if offline/mocked in test suite
        validTripId = candidateId;
      }
    }

    // If still not found, fallback to the first active agency host
    if (!host) {
      host = await prisma.hostProfile.findFirst({
        where: {
          status: { in: ['approved', 'APPROVED', 'draft', 'submitted', 'under_review'] },
        },
      });
    }

    if (!host) {
      throw httpError(404, 'Travel Agency host profile not found');
    }

    const resolvedHostId = host.host_id;

    // Check if a conversation between this customer and agency already exists
    let conversation = await prisma.agencyConversation.findFirst({
      where: {
        customer_id: userId,
        host_profile_id: resolvedHostId,
      },
      include: {
        customer: { select: { user_id: true, name: true, email: true, picture: true, phone: true } },
        host_profile: { select: { host_id: true, user_id: true, display_name: true, logo_url: true } },
        trip: { select: { trip_id: true, name: true, destination: true, price_per_person: true, cover_url: true } },
        tour: { select: { tour_id: true, title: true, destination_city: true, base_price: true, cover_image_url: true } },
        messages: { orderBy: { created_at: 'asc' } },
      },
    });

    if (conversation) {
      // Update trip context and last_message_at if trip_id was provided
      const updateData: Record<string, any> = { last_message_at: new Date() };
      if (validTripId && conversation.trip_id !== validTripId) {
        updateData.trip_id = validTripId;
      }
      if (validTourId && conversation.tour_id !== validTourId) {
        updateData.tour_id = validTourId;
      }
      if (tripName && conversation.trip_name !== tripName) {
        updateData.trip_name = tripName;
      }

      await prisma.agencyConversation.update({
        where: { conversation_id: conversation.conversation_id },
        data: updateData,
      });

      // If initial message provided, append message
      if (data.initial_message && data.initial_message.trim()) {
        const initialText = data.initial_message.trim();
        const msg = await prisma.agencyConversationMessage.create({
          data: {
            conversation_id: conversation.conversation_id,
            sender_id: userId,
            sender_role: 'CUSTOMER',
            message: initialText,
          },
        });
        conversation.messages.push(msg);
      }
    } else {
      // Create new canonical conversation
      conversation = await prisma.agencyConversation.create({
        data: {
          customer_id: userId,
          host_profile_id: resolvedHostId,
          trip_id: validTripId,
          tour_id: validTourId,
          trip_name: tripName,
          status: 'active',
          last_message_text: data.initial_message || '',
          last_message_at: new Date(),
        },
        include: {
          customer: { select: { user_id: true, name: true, email: true, picture: true, phone: true } },
          host_profile: { select: { host_id: true, user_id: true, display_name: true, logo_url: true } },
          trip: { select: { trip_id: true, name: true, destination: true, price_per_person: true, cover_url: true } },
          tour: { select: { tour_id: true, title: true, destination_city: true, base_price: true, cover_image_url: true } },
          messages: { orderBy: { created_at: 'asc' } },
        },
      });

      // If initial message provided, append message
      if (data.initial_message && data.initial_message.trim()) {
        const initialText = data.initial_message.trim();
        const msg = await prisma.agencyConversationMessage.create({
          data: {
            conversation_id: conversation.conversation_id,
            sender_id: userId,
            sender_role: 'CUSTOMER',
            message: initialText,
          },
        });
        conversation.messages = [msg];
      }
    }

    const resolvedTripName =
      conversation.tour?.title ||
      conversation.trip?.name ||
      conversation.trip_name ||
      tourInfo?.title ||
      tripName ||
      'Trip Package Inquiry';

    return {
      id: conversation.conversation_id,
      conversation_id: conversation.conversation_id,
      customerId: conversation.customer_id,
      customerUserId: conversation.customer_id,
      customerName: conversation.customer?.name || 'Traveler',
      customerEmail: conversation.customer?.email || '',
      customerPhone: conversation.customer?.phone || '',
      customerPicture: conversation.customer?.picture || '',
      hostProfileId: conversation.host_profile_id,
      host_profile_id: conversation.host_profile_id,
      agencyName: conversation.host_profile?.display_name || 'Verified Travel Agency',
      agencyLogo: conversation.host_profile?.logo_url || '',
      tripId: conversation.tour_id || conversation.trip_id || candidateId,
      tourId: conversation.tour_id || validTourId,
      tripName: resolvedTripName,
      tripPrice: conversation.tour?.base_price ?? conversation.trip?.price_per_person ?? tourInfo?.price,
      tripDestination: conversation.tour?.destination_city ?? conversation.trip?.destination ?? undefined,
      tripCover: conversation.tour?.cover_image_url ?? conversation.trip?.cover_url ?? undefined,
      status: conversation.status,
      lastMessageText: conversation.last_message_text || (conversation.messages[conversation.messages.length - 1]?.message ?? ''),
      last_message_text: conversation.last_message_text || (conversation.messages[conversation.messages.length - 1]?.message ?? ''),
      lastMessageAt: conversation.last_message_at,
      last_message_at: conversation.last_message_at,
      updatedAt: new Date(conversation.updated_at || conversation.last_message_at).getTime(),
      messages: conversation.messages.map((m) => ({
        id: m.message_id,
        messageId: m.message_id,
        message_id: m.message_id,
        conversationId: conversation.conversation_id,
        conversation_id: conversation.conversation_id,
        sender: m.sender_role.toLowerCase() === 'agency' ? 'agency' : 'customer',
        senderRole: m.sender_role,
        sender_role: m.sender_role,
        senderId: m.sender_id,
        sender_id: m.sender_id,
        text: m.message,
        message: m.message,
        timestamp: new Date(m.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
        time: new Date(m.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
        createdAt: m.created_at,
        created_at: m.created_at,
        // Required by the client read-receipt gate: without it every agency
        // message looks unread and the traveler re-PATCHes on every load.
        read_at: m.read_at,
        edited: Boolean(m.edited_at),
        edited_at: m.edited_at,
        reply_to_id: m.reply_to_id,
        reply_to_text: m.reply_to_text,
        reply_to_sender_role: m.reply_to_sender_role,
      })),
    };
  }

  /**
   * Send a message in an agency conversation
   */
  static async sendConversationMessage(userId: string, conversationId: string, text: string, roleHint?: string, replyToId?: string) {
    if (!text || !text.trim()) {
      throw httpError(400, 'Message text is required');
    }

    const conversation = await prisma.agencyConversation.findUnique({
      where: { conversation_id: conversationId },
      include: {
        host_profile: { select: { user_id: true, host_id: true } },
      },
    });

    if (!conversation) {
      throw httpError(404, 'Conversation not found');
    }

    // Determine sender role & authorization
    const isAgency = conversation.host_profile?.user_id === userId || conversation.host_profile?.host_id === userId;
    const isCustomer = conversation.customer_id === userId;

    if (!isAgency && !isCustomer) {
      throw httpError(403, 'You are not authorized to send messages in this conversation');
    }

    let senderRole: 'CUSTOMER' | 'AGENCY';
    const normalizedHint = roleHint?.toUpperCase();
    if (normalizedHint === 'CUSTOMER' && isCustomer) {
      senderRole = 'CUSTOMER';
    } else if (normalizedHint === 'AGENCY' && isAgency) {
      senderRole = 'AGENCY';
    } else if (isCustomer && !isAgency) {
      senderRole = 'CUSTOMER';
    } else if (isAgency && !isCustomer) {
      senderRole = 'AGENCY';
    } else {
      // User is both (testing chatting with their own agency):
      // If user is the customer on this conversation, default to CUSTOMER
      senderRole = conversation.customer_id === userId ? 'CUSTOMER' : 'AGENCY';
    }

    let replyTo: { message_id: string; message: string; sender_role: string } | null = null;
    if (replyToId) {
      const quoted = await prisma.agencyConversationMessage.findUnique({
        where: { message_id: replyToId },
        select: { message_id: true, conversation_id: true, message: true, sender_role: true },
      });
      if (!quoted || quoted.conversation_id !== conversationId) {
        throw httpError(400, 'The message you are replying to no longer exists');
      }
      replyTo = quoted;
    }

    const msg = await prisma.agencyConversationMessage.create({
      data: {
        conversation_id: conversationId,
        sender_id: userId,
        sender_role: senderRole,
        message: text.trim(),
        reply_to_id: replyTo?.message_id ?? null,
        reply_to_text: replyTo ? replyTo.message.slice(0, 200) : null,
        reply_to_sender_role: replyTo?.sender_role ?? null,
      },
    });

    await prisma.agencyConversation.update({
      where: { conversation_id: conversationId },
      data: {
        last_message_text: text.trim(),
        last_message_at: new Date(),
        // Keyed on the role actually stored, not on `isAgency`. A user who is
        // both customer and agency on a thread and sends as CUSTOMER must not
        // file the thread as an operator response.
        status: senderRole === 'AGENCY' ? 'responded' : 'active',
      },
    });

    const resultMsg = {
      id: msg.message_id,
      messageId: msg.message_id,
      message_id: msg.message_id,
      conversationId: conversationId,
      conversation_id: conversationId,
      sender: senderRole === 'AGENCY' ? 'agency' : 'customer',
      senderRole: senderRole,
      sender_role: senderRole,
      senderId: userId,
      sender_id: userId,
      text: msg.message,
      message: msg.message,
      timestamp: new Date(msg.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
      time: new Date(msg.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
      createdAt: msg.created_at,
      created_at: msg.created_at,
      edited: false,
      edited_at: null,
      reply_to_id: msg.reply_to_id,
      reply_to_text: msg.reply_to_text,
      reply_to_sender_role: msg.reply_to_sender_role,
    };

    // Broadcast message over WebSocket room
    try {
      await publishWsEvent('agency_chat', conversationId, {
        type: 'new_message',
        data: resultMsg,
      });
    } catch (err) {
      logger.warn({ err }, '[AGENCY_CHAT] Failed to broadcast new_message ws event');
    }

    return resultMsg;
  }

  /**
   * Delete an entire conversation
   */
  static async deleteConversation(userId: string, conversationId: string) {
    const conversation = await prisma.agencyConversation.findUnique({
      where: { conversation_id: conversationId },
      include: { host_profile: { select: { user_id: true } } },
    });

    if (!conversation) {
      throw httpError(404, 'Conversation not found');
    }

    const isAgency = conversation.host_profile?.user_id === userId;
    const isCustomer = conversation.customer_id === userId;

    if (!isAgency && !isCustomer) {
      throw httpError(403, 'Unauthorized to delete this conversation');
    }

    await prisma.agencyConversation.delete({
      where: { conversation_id: conversationId },
    });

    return { success: true, deleted_id: conversationId };
  }

  /**
   * Delete a single message from a conversation
   */
  static async deleteConversationMessage(userId: string, conversationId: string, messageId: string) {
    const message = await prisma.agencyConversationMessage.findUnique({
      where: { message_id: messageId },
      include: {
        conversation: {
          include: { host_profile: { select: { user_id: true } } },
        },
      },
    });

    if (!message || message.conversation_id !== conversationId) {
      throw httpError(404, 'Message not found');
    }

    if (message.sender_id !== userId) {
      throw httpError(403, 'Unauthorized to delete this message');
    }

    await prisma.agencyConversationMessage.delete({
      where: { message_id: messageId },
    });

    const latest = await prisma.agencyConversationMessage.findFirst({
      where: { conversation_id: conversationId },
      orderBy: { created_at: 'desc' },
    });
    if (!latest || latest.created_at <= message.created_at) {
      await prisma.agencyConversation.update({
        where: { conversation_id: conversationId },
        data: {
          last_message_text: latest?.message ?? '',
          last_message_at: latest?.created_at ?? message.conversation.created_at,
        },
      });
    }

    try {
      await publishWsEvent('agency_chat', conversationId, {
        type: 'message_deleted',
        message_id: messageId,
      });
    } catch (err) {
      logger.warn({ err }, '[AGENCY_CHAT] Failed to broadcast message_deleted event');
    }

    return { success: true, deleted_id: messageId };
  }

  /**
   * Edit a single message in a conversation
   */
  static async editConversationMessage(
    userId: string,
    conversationId: string,
    messageId: string,
    text: string
  ) {
    const message = await prisma.agencyConversationMessage.findUnique({
      where: { message_id: messageId },
      include: {
        conversation: {
          include: { host_profile: { select: { user_id: true, host_id: true } } },
        },
      },
    });

    if (!message || message.conversation_id !== conversationId) {
      throw httpError(404, 'Message not found');
    }

    if (message.sender_id !== userId) {
      throw httpError(403, 'You can only edit your own messages');
    }

    const trimmed = (text || '').trim();
    if (!trimmed) {
      throw httpError(400, 'Message cannot be empty');
    }

    const updated = trimmed === message.message
      ? message
      : await prisma.agencyConversationMessage.update({
          where: { message_id: messageId },
          data: { message: trimmed, edited_at: new Date() },
        });

    // Check if this was the last message on the conversation and update preview
    const lastMsg = await prisma.agencyConversationMessage.findFirst({
      where: { conversation_id: conversationId },
      orderBy: { created_at: 'desc' },
    });
    if (lastMsg?.message_id === messageId) {
      await prisma.agencyConversation.update({
        where: { conversation_id: conversationId },
        data: { last_message_text: trimmed },
      });
    }

    const resultMsg = {
      id: updated.message_id,
      messageId: updated.message_id,
      message_id: updated.message_id,
      conversationId: conversationId,
      conversation_id: conversationId,
      sender: updated.sender_role.toLowerCase() === 'agency' ? 'agency' : 'customer',
      senderRole: updated.sender_role,
      sender_role: updated.sender_role,
      senderId: updated.sender_id,
      sender_id: updated.sender_id,
      text: updated.message,
      message: updated.message,
      timestamp: new Date(updated.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
      time: new Date(updated.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
      createdAt: updated.created_at,
      created_at: updated.created_at,
      read_at: updated.read_at,
      edited: Boolean(updated.edited_at),
      edited_at: updated.edited_at,
      reply_to_id: updated.reply_to_id,
      reply_to_text: updated.reply_to_text,
      reply_to_sender_role: updated.reply_to_sender_role,
    };

    try {
      await publishWsEvent('agency_chat', conversationId, {
        type: 'message_edited',
        data: resultMsg,
      });
    } catch (err) {
      logger.warn({ err }, '[AGENCY_CHAT] Failed to broadcast message_edited event');
    }

    return resultMsg;
  }

  /**
   * Get all messages for a specific conversation (REST initial load / pagination / recovery)
   */
  static async getConversationMessages(userId: string, conversationId: string) {
    const conversation = await prisma.agencyConversation.findUnique({
      where: { conversation_id: conversationId },
      include: {
        host_profile: { select: { user_id: true, host_id: true } },
      },
    });

    if (!conversation) {
      throw httpError(404, 'Conversation not found');
    }

    const isAgency = conversation.host_profile?.user_id === userId || conversation.host_profile?.host_id === userId;
    const isCustomer = conversation.customer_id === userId;

    if (!isAgency && !isCustomer) {
      throw httpError(403, 'You are not authorized to view messages in this conversation');
    }

    const messages = await prisma.agencyConversationMessage.findMany({
      where: { conversation_id: conversationId },
      orderBy: { created_at: 'asc' },
    });

    return messages.map((m) => ({
      id: m.message_id,
      messageId: m.message_id,
      message_id: m.message_id,
      conversationId: conversationId,
      conversation_id: conversationId,
      sender: m.sender_role.toLowerCase() === 'agency' ? 'agency' : 'customer',
      senderRole: m.sender_role,
      sender_role: m.sender_role,
      senderId: m.sender_id,
      sender_id: m.sender_id,
      text: m.message,
      message: m.message,
      timestamp: new Date(m.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
      time: new Date(m.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
      createdAt: m.created_at,
      created_at: m.created_at,
      read_at: m.read_at,
      edited: Boolean(m.edited_at),
      edited_at: m.edited_at,
      reply_to_id: m.reply_to_id,
      reply_to_text: m.reply_to_text,
      reply_to_sender_role: m.reply_to_sender_role,
    }));
  }

  /**
   * Mark all messages in a conversation as read by the viewing user
   */
  static async markConversationAsRead(userId: string, conversationId: string) {
    const conversation = await prisma.agencyConversation.findUnique({
      where: { conversation_id: conversationId },
      include: { host_profile: { select: { user_id: true, host_id: true } } },
    });

    if (!conversation) {
      throw httpError(404, 'Conversation not found');
    }

    const isAgency = conversation.host_profile?.user_id === userId || conversation.host_profile?.host_id === userId;
    const isCustomer = conversation.customer_id === userId;

    if (!isAgency && !isCustomer) {
      throw httpError(403, 'Unauthorized');
    }

    const { count } = await prisma.agencyConversationMessage.updateMany({
      where: {
        conversation_id: conversationId,
        sender_id: { not: userId },
        read_at: null,
      },
      data: {
        read_at: new Date(),
      },
    });

    // Push the receipt to the other party immediately so their client can flip
    // single-check -> double-check without waiting for the next REST poll.
    // `read_status` carries the whole conversation rather than a message id:
    // markConversationAsRead clears *every* unread message at once.
    if (count > 0) {
      try {
        await publishWsEvent('agency_chat', conversationId, {
          type: 'read_status',
          conversation_id: conversationId,
          reader_id: userId,
          reader_role: isAgency ? 'AGENCY' : 'CUSTOMER',
          read_at: new Date().toISOString(),
        });
      } catch (err) {
        logger.warn({ err }, '[AGENCY_CHAT] Failed to broadcast read_status ws event');
      }
    }

    return { success: true };
  }
}
