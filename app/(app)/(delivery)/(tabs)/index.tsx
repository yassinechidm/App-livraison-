import { NotificationBell } from "@/components/notifications/NotificationBell";
import Button from "@/components/ui/Button";
import Card from "@/components/ui/Card";
import Colors from "@/constants/Colors";
import { authService } from "@/services/auth.service";
import { orderService } from "@/services/order.service";
import { PrescriptionImageViewerModal } from "@/src/components/PrescriptionImageViewerModal";
import { Order } from "@/types/order.types";
import { useRouter } from "expo-router";
import {
    FileText,
    MapPin,
    PackageSearch,
    Pill,
    ShoppingBag,
    ShoppingCart,
    User,
} from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Image } from "expo-image";

export default function CourierOrdersFeedScreen() {
  const router = useRouter();
  const [orders, setOrders] = useState<Order[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [user, setUser] = useState<any>(null);
  const [isClaimingId, setIsClaimingId] = useState<string | null>(null);
  const [previewPrescription, setPreviewPrescription] = useState<{
    url: string;
    orderNumber?: string;
    customerName?: string;
    customerPhone?: string;
  } | null>(null);

  useEffect(() => {
    loadData();
    const unsubscribe = orderService.subscribe(() => {
      loadData();
    });

    authService.getSession().then((session: any) => {
      if (session?.user) setUser(session.user);
    });

    return () => {
      unsubscribe();
    };
  }, []);

  async function loadData() {
    try {
      const all = await orderService.getAllOrdersAdmin();
      // Available pool: READY, PREPARING, CONFIRMED, PENDING that are not assigned yet
      const availablePool = all.filter(
        (o) =>
          (o.status === "READY" ||
            o.status === "PREPARING" ||
            o.status === "CONFIRMED" ||
            o.status === "PENDING") &&
          !o.courier_id &&
          !o.driver_name,
      );
      setOrders(availablePool);
    } catch {
      setOrders([]);
    }
  }

  async function onRefresh() {
    setRefreshing(true);
    await loadData();
    setRefreshing(false);
  }

  async function handleClaimOrder(order: Order) {
    setIsClaimingId(order.id);
    try {
      await orderService.claimOrder(order.id);
      await loadData();
      Alert.alert(
        "Commande Prise en Charge",
        `Vous avez accepté la commande ${order.order_number}.\nRendez-vous dans "En Cours" pour suivre la livraison.`,
      );
      router.push("/(app)/(delivery)/(tabs)/active" as any);
    } catch (err: any) {
      Alert.alert(
        "Erreur",
        err?.message || "Impossible d'accepter cette commande.",
      );
    } finally {
      setIsClaimingId(null);
    }
  }

  return (
    <View style={styles.container}>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={Colors.primary}
          />
        }
      >
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: 12,
          }}
        >
          <Text style={[styles.countHeader, { marginBottom: 0 }]}>
            {orders.length}{" "}
            {orders.length > 1
              ? "commandes disponibles"
              : "commande disponible"}
          </Text>
          <NotificationBell />
        </View>

        {orders.length === 0 ? (
          <Card style={styles.emptyCard}>
            <PackageSearch
              size={40}
              color={Colors.textMuted}
              style={{ marginBottom: 12 }}
            />
            <Text style={styles.emptyTitle}>Aucune commande en attente</Text>
            <Text style={styles.emptySub}>
              Les nouvelles commandes de snacks et restaurants à Oujda
              apparaîtront automatiquement ici.
            </Text>
          </Card>
        ) : (
          orders.map((order) => (
            <Card key={order.id} style={styles.orderCard}>
              <View style={styles.cardHeader}>
                <View>
                  <Text style={styles.orderNum}>{order.order_number}</Text>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      marginTop: 4,
                    }}
                  >
                    <User size={14} color={Colors.textSecondary} />
                    <Text style={styles.restoBadge}>
                      {order.customer_name} • {order.customer_phone}
                    </Text>
                  </View>
                </View>
                <View style={styles.pricePill}>
                  <Text style={styles.priceText}>
                    {order.total.toFixed(2)} DH
                  </Text>
                </View>
              </View>

              <View style={styles.divider} />

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  marginBottom: 2,
                }}
              >
                <MapPin size={12} color={Colors.textMuted} />
                <Text style={styles.addressLabel}>ADRESSE DE LIVRAISON</Text>
              </View>
              <Text style={styles.addressText}>
                {order.delivery_address_text}
              </Text>

              <View style={styles.itemsSummary}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    marginBottom: 6,
                  }}
                >
                  <ShoppingBag size={14} color={Colors.textPrimary} />
                  <Text style={styles.itemsTitle}>
                    {order.items?.length || 1} article(s)
                  </Text>
                </View>
                {order.items?.map((item, idx) => (
                  <Text key={idx} style={styles.itemLine}>
                    • {item.quantity}x {item.product_name}
                  </Text>
                ))}
              </View>

              {/* Prescription Preview for Delivery Driver */}
              {order.prescription_image_url ? (
                <View style={styles.prescriptionCardWrap}>
                  <View style={styles.prescriptionBadgeRow}>
                    <Pill size={14} color="#059669" />
                    <Text style={styles.prescriptionBadgeText}>
                      Ordonnance Médicale du client
                    </Text>
                  </View>
                  <TouchableOpacity
                    style={styles.prescriptionThumbCard}
                    onPress={() =>
                      setPreviewPrescription({
                        url: order.prescription_image_url!,
                        orderNumber: order.order_number,
                        customerName: order.customer_name,
                        customerPhone: order.customer_phone,
                      })
                    }
                    activeOpacity={0.88}
                  >
                    <Image
                      source={{ uri: order.prescription_image_url }}
                      style={styles.prescriptionThumb}
                      contentFit="cover" cachePolicy="memory-disk" transition={150}
                    />
                    <View style={styles.zoomOverlay}>
                      <FileText
                        size={12}
                        color="#FFFFFF"
                        style={{ marginRight: 4 }}
                      />
                      <Text style={styles.zoomOverlayText}>
                        Voir l'ordonnance complète
                      </Text>
                    </View>
                  </TouchableOpacity>
                </View>
              ) : null}

              {/* Grocery Request Card for Courier */}
              {order.notes && order.notes.includes("[GROCERY") ? (
                <View style={styles.groceryCardWrap}>
                  <View style={styles.groceryBadgeRow}>
                    <ShoppingCart
                      size={14}
                      color={Colors.primary}
                      strokeWidth={2.0}
                    />
                    <Text style={styles.groceryBadgeText}>
                      Demande de Courses (Supermarché)
                    </Text>
                  </View>
                  <View style={styles.groceryContentBox}>
                    <Text style={styles.groceryListText}>
                      {order.notes.replace(/\[GROCERY[^\]]*\]\s*/i, "")}
                    </Text>
                  </View>
                </View>
              ) : null}

              {order.notes && !order.notes.includes("[GROCERY") ? (
                <Text style={styles.notesText}>Notes : {order.notes}</Text>
              ) : null}

              <View style={styles.cardFooter}>
                <Text style={styles.paymentInfo}>
                  {order.payment_method === "TRANSFER"
                    ? "Virement bancaire"
                    : order.payment_method === "CARD"
                      ? "Payé par Carte"
                      : "Paiement Cash à la livraison"}
                </Text>

                <Button
                  title="Accepter la livraison"
                  onPress={() => handleClaimOrder(order)}
                  isLoading={isClaimingId === order.id}
                  style={styles.claimBtn}
                />
              </View>
            </Card>
          ))
        )}
      </ScrollView>

      {/* Prescription Fullscreen Modal */}
      <PrescriptionImageViewerModal
        visible={!!previewPrescription}
        imageUrl={previewPrescription?.url}
        orderNumber={previewPrescription?.orderNumber}
        customerName={previewPrescription?.customerName}
        customerPhone={previewPrescription?.customerPhone}
        onClose={() => setPreviewPrescription(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#F7F7FF",
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingTop: 50,
    paddingBottom: 16,
    backgroundColor: Colors.white,
    borderBottomWidth: 1,
    borderBottomColor: "#E2E8F0",
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: "900",
    color: Colors.textPrimary,
  },
  headerSub: {
    fontSize: 12,
    color: Colors.textMuted,
    marginTop: 2,
  },
  onlineBadge: {
    backgroundColor: "#ECFDF5",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#10B981",
  },
  onlineBadgeText: {
    fontSize: 10,
    fontWeight: "900",
    color: "#059669",
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 110,
    gap: 12,
  },
  countHeader: {
    fontSize: 12,
    fontWeight: "700",
    color: Colors.textMuted,
  },
  emptyCard: {
    backgroundColor: Colors.white,
    borderRadius: 16,
    padding: 24,
    alignItems: "center",
    borderWidth: 1,
    borderColor: "#CECBF6",
    marginTop: 20,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: "800",
    color: Colors.textPrimary,
    marginBottom: 6,
  },
  emptySub: {
    fontSize: 12,
    color: Colors.textMuted,
    textAlign: "center",
    lineHeight: 18,
  },
  orderCard: {
    backgroundColor: Colors.white,
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: "#CECBF6",
  },
  cardHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
  },
  orderNum: {
    fontSize: 16,
    fontWeight: "900",
    color: Colors.primary,
  },
  restoBadge: {
    fontSize: 12,
    fontWeight: "700",
    color: Colors.textPrimary,
    marginTop: 2,
  },
  pricePill: {
    backgroundColor: "rgba(92, 91, 219, 0.12)",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 10,
  },
  priceText: {
    fontSize: 14,
    fontWeight: "900",
    color: Colors.primary,
  },
  divider: {
    height: 1,
    backgroundColor: "#F7F7FF",
    marginVertical: 10,
  },
  addressLabel: {
    fontSize: 10,
    fontWeight: "800",
    color: Colors.textMuted,
    letterSpacing: 0.5,
  },
  addressText: {
    fontSize: 13,
    fontWeight: "700",
    color: Colors.textPrimary,
    marginTop: 2,
    marginBottom: 8,
  },
  itemsSummary: {
    backgroundColor: "#F7F7FF",
    borderRadius: 10,
    padding: 10,
    marginVertical: 6,
  },
  itemsTitle: {
    fontSize: 11,
    fontWeight: "800",
    color: Colors.textPrimary,
    marginBottom: 4,
  },
  itemLine: {
    fontSize: 11,
    color: Colors.textSecondary,
    marginLeft: 4,
  },
  notesText: {
    fontSize: 11,
    color: Colors.textMuted,
    fontStyle: "italic",
    marginTop: 4,
  },
  cardFooter: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: "#CECBF6",
    gap: 8,
  },
  paymentInfo: {
    fontSize: 11,
    fontWeight: "700",
    color: Colors.textSecondary,
  },
  claimBtn: {
    marginTop: 4,
  },
  prescriptionCardWrap: {
    marginTop: 8,
    marginBottom: 8,
    backgroundColor: "#F0FDF4",
    borderWidth: 1,
    borderColor: "#BBF7D0",
    borderRadius: 14,
    padding: 10,
  },
  prescriptionBadgeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 8,
  },
  prescriptionBadgeText: {
    fontSize: 12,
    fontWeight: "800",
    color: "#059669",
  },
  prescriptionThumbCard: {
    width: "100%",
    height: 110,
    borderRadius: 10,
    overflow: "hidden",
    position: "relative",
    backgroundColor: "#1F2937",
  },
  prescriptionThumb: {
    width: "100%",
    height: "100%",
  },
  zoomOverlay: {
    position: "absolute",
    bottom: 6,
    right: 6,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(17, 24, 39, 0.85)",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  zoomOverlayText: {
    fontSize: 11,
    fontWeight: "800",
    color: "#FFFFFF",
  },
  groceryCardWrap: {
    marginTop: 8,
    marginBottom: 8,
    backgroundColor: "#F0F9FF",
    borderWidth: 1,
    borderColor: "#BAE6FD",
    borderRadius: 14,
    padding: 10,
  },
  groceryBadgeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 6,
  },
  groceryBadgeText: {
    fontSize: 12,
    fontWeight: "800",
    color: Colors.primary,
  },
  groceryContentBox: {
    backgroundColor: "#FFFFFF",
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: "#E0F2FE",
  },
  groceryListText: {
    fontSize: 13,
    color: Colors.textPrimary,
    lineHeight: 18,
    fontWeight: "500",
  },
});
